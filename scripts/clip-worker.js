import { createInferenceTimings, inferenceQueue, sharedInferenceScope } from '../js/services/inferenceRuntime.js';
import { AutoTokenizer, AutoProcessor, SiglipTextModel, SiglipVisionModel, RawImage, env } from '@huggingface/transformers';
import { CLIP_MODEL, CLIP_MODEL_BASE, CLIP_REVISION, CLIP_TAG, CLIP_CACHE, VECTOR_DB, CLIP_TEXT_DTYPE, CLIP_VISION_DTYPE, CLIP_DIMENSION, CLIP_TEXT_MAX_LENGTH, COMPACT_MODEL_ASSETS } from '../js/ml/clipConfig.js';
import { fetchCompactModelFile, workerModelCache } from '../js/services/modelStorage.js';
import { normalizedVector } from '../js/services/imagePreferences.js';
import { fullFrameImage, centerCropImage } from '../js/services/imagePixels.js';

const timings = createInferenceTimings('clip'), channel = typeof self.postMessage === 'function' ? self : sharedInferenceScope(self, 'clip');
const VECTOR_TAG = `${CLIP_TAG}:validated-wasm-v1`, backend = 'wasm', memory = new Map(), fileTransfers = new Map();
const status = detail => channel.postMessage({ type: 'status', ...detail });
const modelSource = CLIP_MODEL_BASE.replace(/\/$/, ''), sourceSplit = modelSource.lastIndexOf('/');
Object.assign(env, { allowLocalModels: false, remoteHost: modelSource.slice(0, sourceSplit), remotePathTemplate: modelSource.slice(sourceSplit + 1), useBrowserCache: false, useCustomCache: true, useFSCache: false, cacheKey: CLIP_CACHE });
env.backends.onnx.wasm.numThreads = 1; env.backends.onnx.wasm.proxy = false;

function reportModelDownload(detail) {
  if (!COMPACT_MODEL_ASSETS[detail.file]?.downloadBytes) return;
  fileTransfers.set(detail.file, detail.loaded);
  status({ phase: 'loading', downloadProgress: { loaded: [...fileTransfers.values()].reduce((s, b) => s + b, 0), total: Object.values(COMPACT_MODEL_ASSETS).reduce((s, a) => s + (a.downloadBytes || 0), 0), stage: detail.stage } });
}
const modelFileCache = workerModelCache(CLIP_CACHE, timings);
env.customCache = { ...modelFileCache, match: async req => {
  const res = await modelFileCache.match(req), url = typeof req === 'string' ? req : req?.url, file = url?.startsWith(CLIP_MODEL_BASE) ? url.slice(CLIP_MODEL_BASE.length) : '';
  if (res && COMPACT_MODEL_ASSETS[file]?.downloadBytes) reportModelDownload({ file, loaded: COMPACT_MODEL_ASSETS[file].downloadBytes, stage: 'loading' });
  return res;
} };
let models = null, role = 'full', allowDownloads = false, runtimeReady, database, vectorWrites = 0;
const originalFetch = env.fetch;
env.fetch = (input, options) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (self.location?.href && ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'].some(f => url === new URL(`./runtime/${f}`, self.location.href).href)) return originalFetch(input, options);
  if (!allowDownloads) throw new Error('Model files are missing. Download the local image model in Settings to continue.');
  return fetchCompactModelFile(input, options, originalFetch, reportModelDownload);
};
const prepareRuntime = () => runtimeReady ||= Promise.resolve().then(() => { env.backends.onnx.wasm.wasmPaths = { mjs: new URL('./runtime/ort-wasm-simd-threaded.asyncify.mjs', self.location.href).href, wasm: new URL('./runtime/ort-wasm-simd-threaded.asyncify.wasm', self.location.href).href }; }).catch(err => { runtimeReady = null; throw err; });

async function db() {
  if (!self.indexedDB) return null;
  if (!database) database = new Promise(resolve => {
    const req = indexedDB.open(VECTOR_DB, 1); req.onupgradeneeded = () => req.result.createObjectStore('vectors', { keyPath: 'key' }); req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const conn = req.result; conn.onversionchange = () => { conn.close(); database = null; };
      try { const st = conn.transaction('vectors', 'readwrite').objectStore('vectors'); st.openKeyCursor().onsuccess = ({ target }) => { const it = target.result; if (!it) return; if (typeof it.key === 'string' && (!it.key.startsWith(`${VECTOR_TAG}:`) || it.key.includes(':image:') || it.key.includes(':crop68:'))) st.delete(it.key); it.continue(); }; } catch {}
      resolve(conn);
    };
  });
  return database.catch(() => null);
}
const rememberVector = (k, v) => { memory.delete(k); memory.set(k, v); if (memory.size > 80) memory.delete(memory.keys().next().value); return v; };
async function readVector(key) {
  if (memory.has(key)) return rememberVector(key, memory.get(key));
  try {
    const conn = await db(); if (!conn) return null;
    const rec = await new Promise((res, rej) => { const r = conn.transaction('vectors').objectStore('vectors').get(key); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    return rec ? rememberVector(key, normalizedVector(rec.vector)) : null;
  } catch { return null; }
}
async function storeVector(key, vector) {
  const conn = await db(); rememberVector(key, vector);
  if (conn) try {
    const st = conn.transaction('vectors', 'readwrite').objectStore('vectors'); st.put({ key, vector: Float32Array.from(vector), accessedAt: Date.now() });
    if ((++vectorWrites & 31) === 0) st.getAll().onsuccess = ({ target }) => target.result.sort((a, b) => b.accessedAt - a.accessedAt).slice(600).forEach(i => st.delete(i.key));
  } catch {}
  return vector;
}
async function cachedMany(keys, compute) {
  const vectors = await Promise.all(keys.map(readVector)), misses = new Map();
  vectors.forEach((v, i) => { if (!v && !misses.has(keys[i])) misses.set(keys[i], i); });
  const missing = [...misses.values()];
  if (missing.length) {
    const computed = await compute(missing); if (computed.length !== missing.length) throw new Error('Invalid embedding batch.');
    for (let r = 0; r < missing.length; r++) { const i = missing[r]; vectors[i] = normalizedVector(computed[r]); await storeVector(keys[i], vectors[i]); }
    vectors.forEach((v, i) => { if (!v) vectors[i] = vectors[misses.get(keys[i])]; });
  }
  return vectors;
}
function outputRows(tensor, count) {
  const conv = tensor.type === 'float16' ? tensor.to('float32') : null;
  try { const vals = (conv || tensor).data; if (vals.length !== count * CLIP_DIMENSION) throw new Error('Invalid embedding dimensions.'); return Array.from({ length: count }, (_, r) => Array.from(vals.subarray(r * CLIP_DIMENSION, (r + 1) * CLIP_DIMENSION))); }
  finally { conv?.dispose(); }
}
async function initialize() {
  if (models) return models;
  return models = timings.measure('initialize', async () => {
    status({ phase: 'loading', message: 'Loading local image and text models…' }); await prepareRuntime();
    const cfg = { revision: CLIP_REVISION, progress_callback: d => status({ phase: 'loading', file: d.file, progress: d.progress, loaded: d.loaded, total: d.total }), local_files_only: false }, visionOnly = role === 'vision';
    const [tokenizer, processor] = await Promise.all([visionOnly ? null : AutoTokenizer.from_pretrained(CLIP_MODEL, cfg), AutoProcessor.from_pretrained(CLIP_MODEL, cfg)]);
    const towers = await Promise.allSettled([
      visionOnly ? null : SiglipTextModel.from_pretrained(CLIP_MODEL, { ...cfg, device: backend, dtype: CLIP_TEXT_DTYPE }),
      SiglipVisionModel.from_pretrained(CLIP_MODEL, { ...cfg, device: backend, dtype: CLIP_VISION_DTYPE })
    ]);
    const failed = towers.find(r => r.status === 'rejected');
    if (failed) { await Promise.allSettled(towers.map(r => r.status === 'fulfilled' && r.value?.dispose())); throw failed.reason; }
    const [textModel, visionModel] = towers.map(r => r.value); status({ phase: 'ready', backend, message: 'Local image model is ready.' });
    return { tokenizer, processor, textModel, visionModel };
  }).catch(err => { models = null; throw err; });
}
async function run({ type, payload }, current = () => true) {
  const model = await initialize(); if (!current()) return;
  if (type === 'initialize') return { backend, model: CLIP_TAG };
  if (type === 'texts') {
    if (!model.textModel) throw new Error('This worker only scores images.');
    const texts = payload.texts; if (!Array.isArray(texts) || texts.length > 20 || texts.some(t => typeof t !== 'string' || t.length > 2000)) throw new Error('Invalid text embedding request.');
    const result = [];
    for (let start = 0; start < texts.length; start += 8) {
      if (!current()) return; const batch = texts.slice(start, start + 8);
      result.push(...await cachedMany(batch.map(t => `${VECTOR_TAG}:text:${t}`), async missing => {
        const inputs = model.tokenizer(missing.map(i => batch[i].toLowerCase()), { padding: 'max_length', max_length: CLIP_TEXT_MAX_LENGTH, truncation: true }); let out;
        try { out = await timings.measure('text-forward', () => model.textModel({ input_ids: inputs.input_ids }), { batch: missing.length }); return outputRows(out.text_embeds || out.pooler_output, missing.length); }
        finally { for (const t of [...Object.values(inputs), ...Object.values(out || {})]) t?.dispose?.(); }
      }));
    }
    return result;
  }
  if (type === 'image') {
    const blob = payload.blob; if (!(blob instanceof Blob) || blob.size > 128_000 || !/^image\/(png|jpeg|webp)$/.test(blob.type)) throw new Error('Invalid thumbnail.');
    const image = await RawImage.fromBlob(blob); if (image.width > 384 || image.height > 384) throw new Error('Thumbnail is too large.'); if (!current()) return;
    const frames = [fullFrameImage(image, RawImage), ...(payload.multiView ? [centerCropImage(image, RawImage, 256, 0.68)] : [])], inputs = await model.processor(await Promise.all(frames));
    let out, fullVector, cropVector;
    try { if (!current()) return; out = await timings.measure('image-forward', () => model.visionModel({ pixel_values: inputs.pixel_values }), { batch: frames.length }); [fullVector, cropVector] = outputRows(out.image_embeds || out.pooler_output, frames.length); }
    finally { for (const t of [...Object.values(inputs), ...Object.values(out || {})]) t?.dispose?.(); }
    return payload.multiView ? { vector: normalizedVector(fullVector.map((v, i) => 0.55 * v + 0.45 * cropVector[i])), fullVector, cropVector } : fullVector;
  }
  throw new Error('Unsupported model request.');
}
channel.onmessage = inferenceQueue(channel, (data, current) => {
  allowDownloads = data.allowDownloads === true; if (!models && data.role === 'vision') role = 'vision';
  if (!models) env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, Math.floor(Number(data.threads) || 1))) : 1;
  return run(data, current);
}, timings);
