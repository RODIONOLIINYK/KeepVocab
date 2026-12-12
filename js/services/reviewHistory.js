// Dated review observations in IndexedDB with localStorage fallback + merged-sense source aliases.
import { FSRS_CHANNELS, deserializeFsrsCard, isValidFsrsCard, serializeFsrsCard } from './srsEngine.js?v=18908';
import { sourceDefinitionFingerprint } from './learningDefinitions.js?v=18908';

export const REVIEW_HISTORY_DB = 'keepvocab-review-history-v1', MAX_REVIEW_EVENTS = 50000;
const FALLBACK_KEY = 'keepvocab_review_history_fallback_v1';
const iso = v => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : '');
const bounded = (v, max, fb = 0) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(max, Number(v))) : fb);
const str = (v, max) => String(v || '').slice(0, max);

export const reviewHistoryIdentity = w => JSON.stringify([w?.courseId || 'english', w?.monthYear || '', String(w?.id || ''), sourceDefinitionFingerprint(w)]);
export function normalizeReviewHistorySources(sources) {
  const entries = new Map();
  for (const s of Array.isArray(sources) ? sources : []) {
    if (typeof s?.wordId === 'string' && s.wordId && s.wordId.length <= 500 && typeof s.senseId === 'string' && /^source-v1-[a-f0-9]{16}$/.test(s.senseId)) entries.set(JSON.stringify([s.wordId, s.senseId]), { wordId: s.wordId, senseId: s.senseId });
  }
  return [...entries.values()].sort((a, b) => a.wordId.localeCompare(b.wordId) || a.senseId.localeCompare(b.senseId));
}
export function reviewHistorySources(word) {
  const own = { wordId: String(word?.id || ''), senseId: sourceDefinitionFingerprint(word) };
  const aliases = word?.reviewHistoryIdentity === reviewHistoryIdentity(word) && Array.isArray(word?.reviewHistoryAliases) ? word.reviewHistoryAliases : [];
  return normalizeReviewHistorySources([own, ...aliases]);
}
export function withReviewHistorySources(word, sources) {
  const { reviewHistoryIdentity: _, reviewHistoryAliases: __, ...record } = word, ownFp = sourceDefinitionFingerprint(word);
  const aliases = normalizeReviewHistorySources(sources).filter(s => s.wordId !== String(word.id) || s.senseId !== ownFp);
  return aliases.length ? { ...record, reviewHistoryIdentity: reviewHistoryIdentity(word), reviewHistoryAliases: aliases } : record;
}
export function indexReviewEvents(events) {
  const grouped = new Map();
  for (const e of events) (grouped.get(e.wordId) || grouped.set(e.wordId, []).get(e.wordId)).push(e);
  return grouped;
}
export const reviewEventsForWord = (word, grouped) => [...new Set(reviewHistorySources(word).map(s => s.wordId))].flatMap(id => grouped.get(id) || []);

export function normalizeReviewEvent(input) {
  const occurredAt = iso(input?.occurredAt), mem = input?.memory;
  if (!input || typeof input.id !== 'string' || !input.id || input.id.length > 200 || !input.wordId || !occurredAt
    || !FSRS_CHANNELS.includes(input.channel) || ![1, 2, 3, 4].includes(input.grade) || !isValidFsrsCard(mem?.before) || !isValidFsrsCard(mem?.after)) return null;
  const at = new Date(occurredAt);
  const context = Array.isArray(input.context) && input.context.length <= 40 && input.context.every(Number.isFinite) ? input.context.map(v => Math.max(-1, Math.min(1, v))) : [];
  return {
    version: 1, id: input.id, deviceId: str(input.deviceId, 100), wordId: str(input.wordId, 500), senseId: str(input.senseId, 500),
    monthYear: str(input.monthYear, 40), occurredAt, channel: input.channel, grade: input.grade,
    exerciseType: str(input.exerciseType, 100), recallType: str(input.recallType, 40), correct: Boolean(input.correct),
    hintsUsed: bounded(input.hintsUsed, 100), producedUnaided: Boolean(input.producedUnaided),
    responseTimeMs: input.responseTimeMs == null ? null : bounded(input.responseTimeMs, 3600000),
    confidence: input.confidence == null ? null : bounded(input.confidence, 1), learnerRating: str(input.learnerRating, 10),
    confusedWithWordId: str(input.confusedWithWordId, 500), sessionId: str(input.sessionId, 150), position: bounded(input.position, 10000),
    timezone: str(input.timezone, 100), utcOffsetMinutes: Math.max(-840, Math.min(840, Number(input.utcOffsetMinutes) || 0)), context,
    memory: { before: serializeFsrsCard(deserializeFsrsCard(mem.before, at)), after: serializeFsrsCard(deserializeFsrsCard(mem.after, at)), revision: bounded(mem.revision, 1e6), retention: bounded(mem.retention, 1, 0.9), scheduled: mem.scheduled !== false }
  };
}

export function mergeReviewEvents(...groups) {
  const records = new Map();
  for (const input of groups.flat()) {
    const e = normalizeReviewEvent(input), prev = e && records.get(e.id);
    if (e && (!prev || JSON.stringify(e) > JSON.stringify(prev))) records.set(e.id, e);
  }
  return [...records.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id)).slice(-MAX_REVIEW_EVENTS);
}

const idbReq = (req, msg) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(msg ? new Error(msg) : req.error); });
const idbTx = (db, mode, fn) => new Promise((res, rej) => { const tx = db.transaction('events', mode); fn(tx.objectStore('events')); tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); });

export class ReviewHistoryStore {
  constructor(storage, indexedDB = globalThis.indexedDB) {
    Object.assign(this, { storage, records: new Map(), error: '', database: null, count: 0 });
    this.ready = this.load(indexedDB); this.queue = this.ready;
  }
  async load(indexedDB) {
    let fallback = [];
    try { fallback = JSON.parse(this.storage?.getItem(FALLBACK_KEY) || '[]'); } catch { /* ignore */ }
    fallback = mergeReviewEvents(Array.isArray(fallback) ? fallback : []).slice(-1000);
    if (indexedDB) try {
      this.database = await new Promise((res, rej) => {
        const req = indexedDB.open(REVIEW_HISTORY_DB, 2);
        req.onupgradeneeded = () => { const db = req.result, s = db.objectStoreNames.contains('events') ? req.transaction.objectStore('events') : db.createObjectStore('events', { keyPath: 'id' }); if (!s.indexNames.contains('byTime')) s.createIndex('byTime', 'occurredAt'); };
        req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); res(req.result); };
        req.onerror = () => rej(req.error); req.onblocked = () => rej(new Error('Review history is open in another app window.'));
      });
      if (fallback.length) await this.persist(fallback);
      this.storage?.removeItem(FALLBACK_KEY); return this;
    } catch { this.database = null; this.error = 'Review history is using limited fallback storage on this device.'; }
    this.records = new Map(fallback.map(e => [e.id, e])); this.count = this.records.size; return this;
  }
  async persist(events) {
    await idbTx(this.database, 'readwrite', store => { for (const e of events) { const r = store.get(e.id); r.onsuccess = () => { if (!r.result || JSON.stringify(e) > JSON.stringify(r.result)) store.put(e); }; } });
    this.count = await idbReq(this.database.transaction('events').objectStore('events').count());
    if (this.count > MAX_REVIEW_EVENTS) await idbTx(this.database, 'readwrite', store => {
      let rem = this.count - MAX_REVIEW_EVENTS; const cur = store.index('byTime').openCursor();
      cur.onsuccess = () => { if (cur.result && rem > 0) { cur.result.delete(); rem--; this.count--; cur.result.continue(); } };
    });
  }
  merge(events) {
    return (this.queue = this.queue.catch(() => {}).then(async () => {
      const incoming = mergeReviewEvents(Array.isArray(events) ? events : []);
      if (this.database) try { await this.persist(incoming); this.error = ''; return { count: this.count }; }
      catch { this.error = 'Could not write full review history. New events are retained in fallback storage.'; }
      const merged = mergeReviewEvents([...this.records.values()], incoming), combined = merged.slice(-1000);
      this.records = new Map(combined.map(e => [e.id, e])); if (!this.database) this.count = combined.length;
      try { this.storage?.setItem(FALLBACK_KEY, JSON.stringify(combined)); }
      catch { this.error = 'Review history storage is full. Your current word schedules are still saved.'; }
      if (!this.database && merged.length > 1000) this.error = 'Full history storage is unavailable; only the latest 1,000 events survive restart on this device.';
      return { count: this.count };
    }));
  }
  append(event) { return this.merge([event]); }
  async all() {
    await this.queue;
    if (!this.database) return [...this.records.values()];
    return mergeReviewEvents(await idbReq(this.database.transaction('events').objectStore('events').getAll(), 'Review history could not be read on this device.'), [...this.records.values()]);
  }
}
