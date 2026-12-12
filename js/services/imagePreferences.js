import { CLIP_TAG, ARCHIVED_CLIP_TAGS, CLIP_DIMENSION } from '../ml/clipConfig.js';
import { bytesToBase64, base64ToBytes } from '../utils/base64.js';

export const PREFERENCE_DIMENSION = CLIP_DIMENSION + 3, MAX_LABELS = 256, COMPARISON_RECORD_MODEL = `${CLIP_TAG}:pairwise-v1`;
const VALID_DIMS = new Set([PREFERENCE_DIMENSION, 515]), B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const time = v => Date.parse(v || '') || 0, clamp = (v, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
export const fnv1a = text => { let h = 2166136261; for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
export const sigmoid = v => 1 / (1 + Math.exp(-clamp(v, -30, 30)));
export function normalizedVector(values, dim = CLIP_DIMENSION) {
  if (!values || values.length !== dim || !Array.from(values).every(Number.isFinite)) throw new Error('Invalid embedding vector.');
  const norm = Math.hypot(...values); if (norm < 1e-8) throw new Error('Empty embedding vector.');
  return Array.from(values, v => v / norm);
}
export function cosine(a, b) { if (a.length !== b.length || !a.every(Number.isFinite) || !b.every(Number.isFinite)) throw new Error('Invalid embedding dimensions.'); return clamp(dot(a, b)); }
export const preferenceFeatures = (vec, sem) => [...normalizedVector(vec), ...[sem.selected, sem.margin, sem.unwanted].map(v => clamp(Number(v) || 0))];
export function encodeFeatures(f) { if (f.length !== PREFERENCE_DIMENSION || !f.every(Number.isFinite)) throw new Error('Invalid preference features.'); return bytesToBase64(Uint8Array.from(f, v => Math.round(clamp(v) * 127) & 255)); }
export function encodeFullFeatures(f) {
  if (f.length !== PREFERENCE_DIMENSION || !Array.from(f).every(Number.isFinite)) throw new Error('Invalid preference features.');
  const bytes = new Uint8Array(f.length * 4), view = new DataView(bytes.buffer); f.forEach((v, i) => view.setFloat32(i * 4, clamp(v), true)); return `f32:${bytesToBase64(bytes)}`;
}
export function decodeFeatures(encoded) {
  if (typeof encoded === 'string' && encoded.startsWith('f32:')) {
    const body = encoded.slice(4); if (![2748, 4112].includes(body.length) || !B64_RE.test(body)) throw new Error('Invalid preference record.');
    const bytes = base64ToBytes(body); if (bytes.length % 4 !== 0 || !VALID_DIMS.has(bytes.length / 4)) throw new Error('Invalid preference record.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = Array.from({ length: bytes.length / 4 }, (_, i) => view.getFloat32(i * 4, true));
    if (!out.every(v => Number.isFinite(v) && Math.abs(v) <= 1)) throw new Error('Invalid preference record.'); return out;
  }
  if (typeof encoded !== 'string' || ![688, 1028].includes(encoded.length) || !B64_RE.test(encoded)) throw new Error('Invalid preference record.');
  const bytes = base64ToBytes(encoded); if (!VALID_DIMS.has(bytes.length)) throw new Error('Invalid preference record.');
  return Array.from(bytes, v => (v > 127 ? v - 256 : v) / 127);
}
const fp = w => fnv1a(w.map(v => Number(v).toFixed(9)).join(',')).toString(16).padStart(8, '0');
const recKey = r => `${r.id}|${r.updatedAt}|${r.label}|${r.features}${r.kind === 'comparison' ? `|${r.preferredFeatures}` : ''}`;

export function mergeImageLearning(left = {}, right = {}) {
  left = left && typeof left === 'object' ? left : {}; right = right && typeof right === 'object' ? right : {};
  const resetAt = time(left.resetAt) >= time(right.resetAt) ? left.resetAt || '' : right.resetAt || '', records = new Map(), tags = [CLIP_TAG, ...ARCHIVED_CLIP_TAGS];
  for (const item of [...(Array.isArray(left.records) ? left.records : []), ...(Array.isArray(right.records) ? right.records : [])]) {
    if (!item || typeof item.id !== 'string' || item.id.length > 3000 || ![0, 1].includes(item.label) || !tags.map(t => item.kind === 'comparison' ? `${t}:pairwise-v1` : t).includes(item.model) || time(item.updatedAt) <= time(resetAt) || !time(item.updatedAt)) continue;
    try { decodeFeatures(item.features); if (item.kind === 'comparison') { if (item.label !== 0) continue; decodeFeatures(item.preferredFeatures); } else if (item.kind !== undefined) continue; } catch { continue; }
    const clean = { id: item.id, model: item.model, label: item.label, features: item.features, updatedAt: item.updatedAt, ...(item.kind === 'comparison' ? { kind: 'comparison', preferredFeatures: item.preferredFeatures } : {}) };
    const prev = records.get(clean.id);
    if (!prev || time(clean.updatedAt) > time(prev.updatedAt) || (time(clean.updatedAt) === time(prev.updatedAt) && JSON.stringify(clean) > JSON.stringify(prev))) records.set(clean.id, clean);
  }
  return { version: 1, resetAt, records: [...records.values()].sort((a, b) => time(a.updatedAt) - time(b.updatedAt) || a.id.localeCompare(b.id)) };
}
export function fitPreferences(records, previous = null) {
  records = records.filter(r => r.model === CLIP_TAG || r.model === COMPARISON_RECORD_MODEL).slice(-MAX_LABELS);
  const examples = records.filter(r => r.kind !== 'comparison').map(r => ({ x: decodeFeatures(r.features), y: r.label }));
  const comparisons = records.filter(r => r.kind === 'comparison').map(r => { const lo = decodeFeatures(r.features); return decodeFeatures(r.preferredFeatures).map((v, i) => v - lo[i]); });
  const pos = examples.filter(e => e.y).length, neg = examples.length - pos;
  if (records.length < 8 || pos < 2 || neg + comparisons.length < 2) return null;
  const weights = Array(PREFERENCE_DIMENSION + 1).fill(0);
  for (let epoch = 0; epoch < 40; epoch++) {
    const grad = weights.map((v, i) => v * (i === PREFERENCE_DIMENSION ? 0.05 : 0.2));
    for (const { x, y } of neg >= 2 ? examples : []) { const err = (sigmoid(weights[PREFERENCE_DIMENSION] + dot(x, weights)) - y) * 0.5 / (y ? pos : neg); for (let i = 0; i < x.length; i++) grad[i] += err * x[i]; grad[PREFERENCE_DIMENSION] += err; }
    for (const diff of comparisons) { const err = (sigmoid(dot(diff, weights)) - 1) * 0.5 / comparisons.length; for (let i = 0; i < diff.length; i++) grad[i] += err * diff[i]; }
    for (let i = 0; i < weights.length; i++) weights[i] -= 0.4 * grad[i];
  }
  const before = previous?.weights?.length === weights.length ? previous.weights : weights.map(() => 0);
  return { model: CLIP_TAG, weights, revision: (Number(previous?.revision) || 0) + 1, trainedLabels: records.length, trainedRecordIds: records.map(recKey), trainedComparisons: comparisons.length, trainedPositiveLabels: pos, trainedNegativeLabels: neg, fingerprint: fp(weights), beforeFingerprint: fp(before), deltaL2: Math.hypot(...weights.map((v, i) => v - before[i])), changedParameters: weights.filter((v, i) => Math.abs(v - before[i]) > 1e-9).length, updatedAt: new Date().toISOString() };
}
export function updatePreferenceModel(data, previous = null) {
  const records = mergeImageLearning(data).records, trained = new Set(previous?.trainedRecordIds || []), queued = records.filter(r => !trained.has(recKey(r))).length;
  if (previous && !(previous.trainedRecordIds || []).some(k => !records.some(r => k === recKey(r))) && queued < 4) return { model: previous, queued, trained: false };
  const model = fitPreferences(records, previous); return { model, queued: model ? 0 : queued, trained: Boolean(model) };
}
export const preferenceProbability = (model, features) => !model || model.model !== CLIP_TAG || model.weights?.length !== features.length + 1 || !model.weights.every(Number.isFinite) ? 0.5 : sigmoid(dot(features, model.weights) + model.weights.at(-1));
