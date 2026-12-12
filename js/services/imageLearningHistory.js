import { CLIP_TAG, LEGACY_CLIP_TAG, ARCHIVED_CLIP_TAGS } from '../ml/clipConfig.js';
import { decodeFeatures } from './imagePreferences.js';
import { validRankingEvidence } from './learnedHeads.js';

export const IMAGE_HISTORY_DB = 'keepvocab-image-history-v2', IMAGE_HISTORY_CHUNK = 100;
const PREFIX = 'keepvocab_image_history_v2', iso = v => Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : '', ts = v => Date.parse(v || '') || 0;
const cleanUrl = v => { try { const u = new URL(v); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href.slice(0, 3000) : ''; } catch { return ''; } };
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = tx => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); });

export function normalizeImageEvent(input) {
  if (!input || typeof input.id !== 'string' || !input.id || input.id.length > 3000 || !iso(input.updatedAt) || ![0, 1].includes(input.label)) return null;
  try { decodeFeatures(input.features); if (input.kind === 'comparison') decodeFeatures(input.preferredFeatures); if (input.meaningFeatures) decodeFeatures(input.meaningFeatures); } catch { return null; }
  const encoder = input.encoder || input.model?.replace(/:pairwise-v1$/, '') || LEGACY_CLIP_TAG, encoders = [CLIP_TAG, ...ARCHIVED_CLIP_TAGS];
  if ((input.model && input.model.replace(/:pairwise-v1$/, '') !== encoder) || !encoders.includes(encoder) || (input.model && !encoders.flatMap(t => [t, `${t}:pairwise-v1`]).includes(input.model)) || (input.kind && input.kind !== 'comparison')) return null;
  return {
    version: 2, task: input.task === 'semantic' ? 'semantic' : 'preference', id: input.id, key: String(input.key || input.id).slice(0, 3000), deviceId: String(input.deviceId || '').slice(0, 150),
    decisionId: String(input.decisionId || input.id).slice(0, 3000), meaningId: String(input.meaningId || '').slice(0, 1000), updatedAt: iso(input.updatedAt), label: input.label, features: input.features, encoder,
    ...(input.kind === 'comparison' ? { kind: 'comparison', preferredFeatures: input.preferredFeatures } : {}), ...(input.meaningFeatures ? { meaningFeatures: input.meaningFeatures } : {}),
    ...(encoder === CLIP_TAG && validRankingEvidence(input.rankingEvidence) ? { rankingEvidence: { ...Object.fromEntries(['encoder', 'full', 'crop', 'meaning', 'scene', 'contrast', 'unwanted'].map(k => [k, input.rankingEvidence[k]])), ...(Number.isFinite(input.rankingEvidence.baselineScore) ? { baselineScore: input.rankingEvidence.baselineScore } : {}) } } : {}),
    ...(input.feedbackReason === 'background' && input.kind !== 'comparison' && input.label === 0 ? { feedbackReason: 'background' } : {}), preprocessing: String(input.preprocessing || 'legacy-center-crop').slice(0, 100),
    context: { word: String(input.context?.word || '').slice(0, 160), definition: String(input.context?.definition || '').slice(0, 2000), scenes: (Array.isArray(input.context?.scenes) ? input.context.scenes : []).slice(0, 8).map(s => String(s).slice(0, 500)), imageUrl: cleanUrl(input.context?.imageUrl), sourceUrl: cleanUrl(input.context?.sourceUrl), preferredUrl: cleanUrl(input.context?.preferredUrl) },
    ...(Array.isArray(input.predictions) ? { predictions: input.predictions.slice(0, 4).map(p => ({ revision: Math.max(0, Number(p.revision) || 0), chosenScore: Number(p.chosenScore) || 0, alternativeScore: Number(p.alternativeScore) || 0 })) } : {})
  };
}
export function mergeImageEvents(...groups) {
  const records = new Map();
  for (const input of groups.flat()) { const r = normalizeImageEvent(input); if (r && (!records.has(r.id) || JSON.stringify(r) > JSON.stringify(records.get(r.id)))) records.set(r.id, r); }
  return [...records.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
}
export class ImageLearningHistoryStore {
  constructor(storage, indexedDB = globalThis.indexedDB) { Object.assign(this, { storage, database: null, records: new Map(), resetAt: '', error: '', count: 0, summary: {} }); this.ready = this.load(indexedDB); this.queue = this.ready; }
  async load(indexedDB) {
    const fallback = [];
    try { const k = `${PREFIX}_meaningEquivalenceLearning-v1`, s = JSON.parse(this.storage?.getItem(k) || 'null'); if (s && ('records' in s || 'head' in s)) this.storage.setItem(k, JSON.stringify({ corrections: s.corrections || [] })); } catch {}
    try {
      const m = JSON.parse(this.storage?.getItem(PREFIX) || '{}'), reset = JSON.parse(this.storage?.getItem(`${PREFIX}_resetAt`) || 'null');
      this.resetAt = iso(m.resetAt) || ''; if (ts(reset) > ts(this.resetAt)) this.resetAt = iso(reset);
      for (const k of m.chunks || []) fallback.push(...JSON.parse(this.storage.getItem(k) || '[]'));
    } catch { this.error = 'Some saved photo choices could not be read.'; }
    if (indexedDB) try {
      this.database = await new Promise((res, rej) => {
        const r = indexedDB.open(IMAGE_HISTORY_DB, 1);
        r.onupgradeneeded = () => { const e = r.result.createObjectStore('events', { keyPath: 'id' }); ['byKey:key', 'byLabel:label', 'byKind:kind'].forEach(x => e.createIndex(...x.split(':'))); r.result.createObjectStore('state'); };
        r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); res(r.result); }; r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('Photo history is busy.'));
      });
      const tx = this.database.transaction('state', 'readwrite'), st = tx.objectStore('state');
      st.get('meaningEquivalenceLearning-v1').onsuccess = ({ target }) => { if (target.result && ('records' in target.result || 'head' in target.result)) st.put({ corrections: target.result.corrections || [] }, 'meaningEquivalenceLearning-v1'); };
      await done(tx);
      const savedReset = await this.readState('resetAt'); if (ts(savedReset) > ts(this.resetAt)) this.resetAt = savedReset;
      if (fallback.length) await this.persist(mergeImageEvents(fallback).filter(r => ts(r.updatedAt) > ts(this.resetAt)));
      await this.writeState('resetAt', this.resetAt); await this.refreshCount(); return this;
    } catch { this.database = null; }
    this.records = new Map(mergeImageEvents(fallback).filter(r => ts(r.updatedAt) > ts(this.resetAt)).map(r => [r.id, r]));
    await this.refreshCount(); return this;
  }
  async readState(k) { return this.database ? req(this.database.transaction('state').objectStore('state').get(k)) : (() => { try { return JSON.parse(this.storage?.getItem(`${PREFIX}_${k}`) || 'null'); } catch { return null; } })(); }
  async writeState(k, v) { if (!this.database) { this.storage?.setItem(`${PREFIX}_${k}`, JSON.stringify(v, (_, x) => ArrayBuffer.isView(x) ? Array.from(x) : x)); return; } const tx = this.database.transaction('state', 'readwrite'); tx.objectStore('state').put(v, k); await done(tx); }
  async refreshCount() {
    if (!this.database) { const rows = [...this.records.values()]; this.count = rows.length; this.summary = { positive: rows.filter(r => r.label === 1).length, negative: rows.filter(r => r.label === 0 && r.kind !== 'comparison').length, comparisons: rows.filter(r => r.kind === 'comparison').length }; return; }
    const ev = () => this.database.transaction('events').objectStore('events'), [count, positive, comparisons] = await Promise.all([req(ev().count()), req(ev().index('byLabel').count(1)), req(ev().index('byKind').count('comparison'))]);
    this.count = count; this.summary = { positive, comparisons, negative: count - positive - comparisons };
  }
  async persist(events) { const tx = this.database.transaction('events', 'readwrite'), store = tx.objectStore('events'); for (const e of events) store.get(e.id).onsuccess = ({ target }) => { if (!target.result || JSON.stringify(e) > JSON.stringify(target.result)) store.put(e); }; await done(tx); }
  fallbackSave(records) {
    const prev = JSON.parse(this.storage?.getItem(PREFIX) || '{}'), gen = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`, chunks = [];
    try { for (let i = 0; i < records.length; i += IMAGE_HISTORY_CHUNK) { const k = `${PREFIX}_${gen}_${i}`; this.storage?.setItem(k, JSON.stringify(records.slice(i, i + IMAGE_HISTORY_CHUNK))); chunks.push(k); } this.storage?.setItem(PREFIX, JSON.stringify({ resetAt: this.resetAt, chunks })); }
    catch (err) { for (const k of chunks) this.storage?.removeItem(k); throw err; }
    for (const k of prev.chunks || []) this.storage?.removeItem(k);
  }
  merge(events, resetAt = '') {
    return this.queue = this.queue.catch(() => {}).then(async () => {
      if (ts(resetAt) > ts(this.resetAt)) {
        this.resetAt = iso(resetAt); await this.writeState('resetAt', this.resetAt);
        if (this.database) { const tx = this.database.transaction('events', 'readwrite'); tx.objectStore('events').openCursor().onsuccess = ({ target }) => { const c = target.result; if (!c) return; if (ts(c.value.updatedAt) <= ts(this.resetAt)) c.delete(); c.continue(); }; await done(tx); }
      }
      const inc = mergeImageEvents(events).filter(r => ts(r.updatedAt) > ts(this.resetAt));
      if (this.database) await this.persist(inc);
      else { const recs = mergeImageEvents([...this.records.values()], inc).filter(r => ts(r.updatedAt) > ts(this.resetAt)); this.fallbackSave(recs); this.records = new Map(recs.map(r => [r.id, r])); }
      await this.refreshCount(); this.error = ''; return { count: this.count, resetAt: this.resetAt };
    }).catch(err => { this.error = 'Could not save photo preferences. Free some device storage and try again.'; throw err; });
  }
  append(e) { return this.merge([e]); }
  async all() { await this.queue.catch(() => {}); return (this.database ? mergeImageEvents(await req(this.database.transaction('events').objectStore('events').getAll())) : [...this.records.values()]).filter(r => ts(r.updatedAt) > ts(this.resetAt)); }
  async latest(k) { await this.queue.catch(() => {}); const rows = this.database ? await req(this.database.transaction('events').objectStore('events').index('byKey').getAll(k)) : [...this.records.values()].filter(r => r.key === k); return rows.filter(r => ts(r.updatedAt) > ts(this.resetAt)).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)).at(-1); }
  async model() { await this.ready; return this.readState('activeModel'); }
  async saveModel(m) { await this.ready; await this.writeState('activeModel', m); }
}
