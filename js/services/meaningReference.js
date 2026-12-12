import { recordInferenceTimings, createInferenceWorker, resetInferenceWorkers, createWorkerRpc } from './inferenceRuntime.js';
import { MEANING_MODEL_TAG, MEANING_MODEL_BASE, MEANING_CACHE, MEANING_MODEL_ASSETS } from '../ml/meaningConfig.js';
import { meaningComparisonText, meaningEmbeddingText } from './meaningText.js';
import { modelCacheStorage, handleModelCacheRequest, readModelDownload, sha256Hex, hasCachedUrls } from './modelStorage.js';

const PREVIOUS_CACHE = 'keepvocab-meaning-model-v1', PREVIOUS_BASE = 'https://huggingface.co/Rodion228huyfogdrun/KeepVocab-meaning-merge-minilm-l6-v7/resolve/be8ee3e1076958149ee7a1e0ace8615d2c43ee86/';
const PREVIOUS_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'scorer.json', 'onnx/model_fp16.onnx'];
const ASSET_URLS = Object.keys(MEANING_MODEL_ASSETS).map(f => MEANING_MODEL_BASE + f), TOTAL_BYTES = Object.values(MEANING_MODEL_ASSETS).reduce((s, f) => s + f.bytes, 0);
const rpcState = createWorkerRpc(), listeners = new Set();
let worker, installed = false, phase = 'not-installed', message = 'Download the merge model to compare meanings locally.', downloadProgress = null, downloading, preloadPromise, installCheck, removal, generation = 0;

export const getMeaningModelStatus = () => ({ installed, phase, message, ready: phase === 'ready', downloadProgress, downloadMB: Math.ceil(TOTAL_BYTES / 1e6) });
const emit = () => { for (const l of listeners) l(getMeaningModelStatus()); };
export const subscribeMeaningModel = l => (listeners.add(l), () => listeners.delete(l));
const stop = err => { worker?.terminate(); worker = null; rpcState.rejectAll(err); };

export function checkMeaningModelInstalled() {
  if (removal) return Promise.resolve(false); if (installCheck) return installCheck; const started = generation;
  const check = (async () => {
    const complete = await hasCachedUrls(await modelCacheStorage()?.open(MEANING_CACHE), ASSET_URLS, { shouldStop: () => started !== generation });
    if (started !== generation) return false;
    installed = complete; if (!installed && phase !== 'downloading') { phase = 'not-installed'; message = 'Download the merge model to compare meanings locally.'; }
    emit(); return installed;
  })().finally(() => { if (installCheck === check) installCheck = null; });
  return installCheck = check;
}
export async function initializeMeaningModel() {
  const started = generation; if (await checkMeaningModelInstalled()) return preloadMeaningModel();
  const storage = modelCacheStorage(); if (!(await storage?.keys())?.includes(PREVIOUS_CACHE)) return null;
  const urls = new Set((await (await storage.open(PREVIOUS_CACHE)).keys()).map(k => typeof k === 'string' ? k : k.url));
  return started !== generation || removal || !PREVIOUS_FILES.every(f => urls.has(PREVIOUS_BASE + f)) ? null : downloadMeaningModel({ upgrade: true });
}
export async function downloadMeaningModel({ upgrade = false } = {}) {
  if (removal) await removal; if (downloading) return downloading;
  return downloading = (async () => {
    phase = 'downloading'; message = upgrade ? 'Updating your installed merge model…' : 'Downloading merge model…'; downloadProgress = { loaded: 0, total: TOTAL_BYTES, stage: 'downloading' }; emit();
    const cache = await modelCacheStorage()?.open(MEANING_CACHE); if (!cache) throw new Error('Model storage is unavailable.');
    let completed = 0;
    for (const [file, asset] of Object.entries(MEANING_MODEL_ASSETS)) {
      const url = MEANING_MODEL_BASE + file; if (await hasCachedUrls(cache, [url])) { completed += asset.bytes; continue; }
      message = upgrade ? 'Updating your installed merge model…' : `Downloading merge model: ${file}…`; emit();
      const res = await fetch(url, { cache: 'no-store' }); if (!res.ok) throw new Error(`Merge model download failed (${res.status}).`);
      const bytes = await readModelDownload(res, { total: asset.bytes, onProgress: d => { downloadProgress = { loaded: completed + d.loaded, total: TOTAL_BYTES, stage: 'downloading' }; emit(); } });
      downloadProgress = { loaded: completed + bytes.byteLength, total: TOTAL_BYTES, stage: 'verifying' }; emit();
      if (bytes.byteLength !== asset.bytes || await sha256Hex(bytes) !== asset.sha256) throw new Error(`Merge model checksum failed: ${file}.`);
      await cache.put(url, new Response(bytes, { headers: { 'Content-Length': String(bytes.byteLength), 'Content-Type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream' } }));
      completed += asset.bytes;
    }
    generation++; installCheck = null; preloadPromise = null; installed = true; return preloadMeaningModel();
  })().catch(err => { phase = 'error'; message = err.message; emit(); throw err; }).finally(() => { downloading = null; });
}
export async function removeMeaningModel() {
  if (downloading) throw new Error('Wait for the merge model download to finish.'); if (removal) return removal;
  generation++; installed = false; preloadPromise = null; installCheck = null; resetInferenceWorkers('meaning'); stop(new Error('The merge model was removed.'));
  return removal = Promise.resolve().then(async () => {
    const s = modelCacheStorage(); await s?.delete(PREVIOUS_CACHE); await s?.delete(MEANING_CACHE);
    phase = 'not-installed'; downloadProgress = null; message = 'Merge model files removed.'; emit();
  }).catch(err => { phase = 'error'; message = err.message; emit(); throw err; }).finally(() => { removal = null; });
}
function rpc(payload, { signal } = {}) {
  signal?.throwIfAborted(); if (typeof Worker === 'undefined') return Promise.reject(new Error('Web Workers are unavailable.'));
  if (!worker) {
    const active = worker = createInferenceWorker('meaning');
    active.onmessage = ({ data }) => { if (worker !== active) return; recordInferenceTimings(data.timings); if (data.type === 'model-cache') { void handleModelCacheRequest(active, data); return; } rpcState.settle(data, active, { validate: r => r?.model !== MEANING_MODEL_TAG ? 'Meaning model identity mismatch.' : '' }); };
    active.onerror = e => {
      if (worker !== active) return; const removed = e?.message === 'The shared model was disabled or removed.';
      if (removed) { generation++; installCheck = null; preloadPromise = null; installed = false; }
      phase = removed ? 'not-installed' : 'error'; message = removed ? 'Merge model files removed.' : 'The meaning model could not start.'; stop(new Error(message)); emit();
    };
  }
  return rpcState.send(worker, payload, { signal, timeoutMs: 90_000, cancelMessage: 'Meaning comparison cancelled.', onTimeout: () => { phase = 'error'; message = 'Meaning comparison timed out.'; stop(new Error(message)); emit(); } });
}
export function preloadMeaningModel() {
  if (removal) return Promise.resolve(null); if (phase === 'ready' && worker) return Promise.resolve({ model: MEANING_MODEL_TAG }); if (preloadPromise) return preloadPromise;
  const started = generation;
  const op = (async () => {
    if ((!installed && !await checkMeaningModelInstalled()) || started !== generation) return null;
    phase = 'loading'; message = 'Loading merge model…'; downloadProgress = { loaded: TOTAL_BYTES, total: TOTAL_BYTES, stage: 'loading' }; emit();
    const res = await rpc({ type: 'initialize' }); if (started !== generation) return null;
    phase = 'ready'; message = 'Merge model ready. Meanings are compared on this device.'; emit(); return res;
  })().catch(err => { if (started !== generation) return null; phase = 'error'; message = err.message; emit(); throw err; }).finally(() => { if (preloadPromise === op) preloadPromise = null; });
  return preloadPromise = op;
}
export async function scoreReferenceMeaningPairs(senses, pairs, options = {}) {
  const started = generation;
  if ((!installed && !await checkMeaningModelInstalled()) || started !== generation) throw Object.assign(new Error('Download the merge model in Settings to compare meanings locally.'), { code: 'NOT_INSTALLED' });
  const res = await rpc({ type: 'compare', texts: senses.map(s => meaningEmbeddingText(s.sourceDefinition || s.definition)), comparisonTexts: senses.map(s => meaningComparisonText(s.sourceDefinition || s.definition)), pairs }, options);
  if (started !== generation) throw new Error('The merge model installation changed.');
  if (!Array.isArray(res.scores) || res.scores.length !== pairs.length || res.scores.some(s => !Number.isFinite(s) || s < 0 || s > 1)) throw new Error('Invalid meaning model scores.');
  phase = 'ready'; message = 'Merge model ready. Meanings are compared on this device.'; emit(); return res.scores;
}
