import { createImageScoringSession, IMAGE_THUMBNAIL_BATCH_LIMIT, prepareImageThumbnails } from './imagePixels.js';
import { createInferenceTimings, recordInferenceTimings, createInferenceWorker, resetInferenceWorkers, createWorkerRpc } from './inferenceRuntime.js';
import { driveSync } from './driveSync.js?v=18908';
import { CLIP_TAG, CLIP_CACHE, CLIP_DOWNLOAD_URLS, VECTOR_DB, MODEL_DOWNLOAD_MB } from '../ml/clipConfig.js';
import { cosine, normalizedVector, preferenceFeatures, encodeFullFeatures, decodeFeatures, mergeImageLearning, preferenceProbability } from './imagePreferences.js';
import { IMAGE_PREPROCESSING, encodeMeaning, personalizerScore, isCurrentPersonalizer, ImagePersonalizerTraining } from './imagePersonalizer.js';
import { IMAGE_SEMANTIC_FILTER, passesImageSemanticGate, imageEvaluationCandidates, MAX_IMAGE_CANDIDATES, INITIAL_IMAGE_CANDIDATES, imageCandidateBudget } from './imagePolicy.js';
import { invariantRankingScore } from './learnedHeads.js';
import { modelCacheStorage, handleModelCacheRequest, sha256Hex, hasCachedUrls } from './modelStorage.js';

const CONFIG_KEY = 'keepvocab_image_learning_device_v1', MODEL_KEY = 'keepvocab_image_preference_model_v1';
const rpcState = createWorkerRpc(), recentRecords = new Map(), readyHelpers = new Set(), listeners = new Set();
let trainingInstance, cachedModel = null, worker, helpers = [], helpersDisabled = false, preferCPU = false, cancelStartupWarmup = null, warmupPromise = null, activeInitializePromise = null, installCheckPromise = null;
let workerReady = false, workerGeneration = 0, featureGeneration = 0, cacheEpoch = 0, phase = 'off', message = '', downloadProgress = null, backend = '', installed = false, workerStorage, textEncodingDetail = null, feedbackQueue = Promise.resolve();
const training = () => (trainingInstance ||= new ImagePersonalizerTraining(driveSync));

export function scheduleImageModelWarmup(callback, { host = globalThis } = {}) {
  const doc = host.document; if (!doc || typeof callback !== 'function') return () => {};
  let cancelled = false, completed = false, gen = 0, frame = null, idle = null, timer = null, taskCtrl = null;
  const isCurrent = exp => !cancelled && !completed && exp === gen;
  const clearPending = () => { gen++; if (frame !== null) host.cancelAnimationFrame?.(frame); if (idle !== null) host.cancelIdleCallback?.(idle); if (timer !== null) host.clearTimeout?.(timer); taskCtrl?.abort(); frame = idle = timer = taskCtrl = null; };
  const run = exp => { if (!isCurrent(exp)) return; if (doc.hidden) { clearPending(); return; } completed = true; clearPending(); doc.removeEventListener?.('visibilitychange', onVis); try { void Promise.resolve(callback()).catch(() => {}); } catch {} };
  const scheduleBg = exp => {
    if (!isCurrent(exp)) return; if (doc.hidden) { clearPending(); return; }
    timer = host.setTimeout(() => { timer = null; run(exp); }, 750); timer?.unref?.();
    if (typeof host.requestIdleCallback === 'function') { try { idle = host.requestIdleCallback(() => { idle = null; run(exp); }, { timeout: 750 }); } catch {} }
    else if (typeof host.scheduler?.postTask === 'function') { const C = host.AbortController || globalThis.AbortController; taskCtrl = new C(); try { void Promise.resolve(host.scheduler.postTask(() => run(exp), { priority: 'background', signal: taskCtrl.signal })).catch(() => {}); } catch {} }
  };
  const schedule = () => {
    if (cancelled || completed) return; clearPending(); if (doc.hidden) return; const exp = gen;
    if (typeof host.requestAnimationFrame === 'function') frame = host.requestAnimationFrame(() => { frame = null; if (!isCurrent(exp) || doc.hidden) { if (doc.hidden) clearPending(); return; } frame = host.requestAnimationFrame(() => { frame = null; scheduleBg(exp); }); });
    else scheduleBg(exp);
  };
  const onVis = () => { if (!cancelled && !completed) doc.hidden ? clearPending() : schedule(); };
  doc.addEventListener?.('visibilitychange', onVis); schedule();
  return () => { if (!cancelled && !completed) { cancelled = true; clearPending(); doc.removeEventListener?.('visibilitychange', onVis); } };
}

const emit = (detail = {}) => { if (detail.downloadProgress) downloadProgress = detail.downloadProgress; for (const l of listeners) l({ ...getImageLearningStatus(), ...detail }); };
export const subscribeImageLearning = l => (listeners.add(l), () => listeners.delete(l));
const deviceConfig = (s = globalThis.localStorage) => { try { return JSON.parse(s?.getItem(CONFIG_KEY) || '{}') || {}; } catch { return {}; } };
const saveDeviceConfig = (patch, s = globalThis.localStorage) => s?.setItem(CONFIG_KEY, JSON.stringify({ ...deviceConfig(s), ...patch }));
export const imageLearningEnabled = (s = globalThis.localStorage) => deviceConfig(s).enabled === true;
const downloadConsent = (s = globalThis.localStorage) => { const c = deviceConfig(s); return c.downloadConsent === 'accepted' || (c.downloadConsent === undefined && c.enabled === true); };
const startupDownloadAllowed = s => { const c = globalThis.navigator?.connection; return downloadConsent(s) && globalThis.navigator?.onLine !== false && !c?.saveData && c?.type !== 'cellular'; };

export async function hasDownloadedImageModel(cacheStorage = modelCacheStorage()) {
  try {
    if (!cacheStorage) return false;
    const names = await cacheStorage.keys();
    await Promise.all(names.filter(n => /^keepvocab-clip-model-v[12]$/.test(n)).map(n => cacheStorage.delete?.(n)));
    if (!names.includes(CLIP_CACHE)) return false;
    const cache = await cacheStorage.open(CLIP_CACHE), activeUrls = new Set(CLIP_DOWNLOAD_URLS.filter(u => !u.includes('/ort-wasm-')));
    void Promise.resolve(cache.keys?.()).then(ks => Promise.all((ks || []).map(r => { const u = typeof r === 'string' ? r : r?.url; if (u && !activeUrls.has(u)) return cache.delete?.(r); }))).catch(() => {});
    return hasCachedUrls(cache, activeUrls, { inspectAll: true, rejectEmpty: true });
  } catch { return false; }
}
const TEXT_STATUS_MSG = { ready: 'Local text encoder is ready.', installed: 'Installed local text model is available for meaning grouping.', 'not-installed': 'Local text model is not installed; no implicit download will run.', unsupported: 'Web Workers are unavailable in this environment.' };
export function getMeaningTextEncodingStatus(options = {}) {
  const supported = typeof Worker !== 'undefined', ready = supported && Boolean(worker && workerReady), isInstalled = Boolean(installed || ready);
  const lastErr = textEncodingDetail?.status === 'error' ? textEncodingDetail.reason || '' : '', lastCancel = textEncodingDetail?.status === 'cancelled' ? textEncodingDetail.reason || '' : '';
  const status = !supported ? 'unsupported' : ready ? 'ready' : isInstalled ? (lastErr ? 'error' : 'installed') : 'not-installed', reason = ['ready', 'installed'].includes(status) ? '' : lastErr || lastCancel;
  return { available: supported && isInstalled, status, installed: isInstalled, ready, imageLearningEnabled: imageLearningEnabled(options.storage), model: CLIP_TAG, backend: backend || '', reason, message: TEXT_STATUS_MSG[status] || reason || (status === 'cancelled' ? 'Meaning text encoding was cancelled.' : 'Local meaning text encoding failed.') };
}
async function resolveInstalledTextModel(options = {}) {
  if (typeof Worker === 'undefined') return false;
  if (worker && workerReady) return true;
  if (options.cacheStorage) { const ep = cacheEpoch, present = await hasDownloadedImageModel(options.cacheStorage); if (ep !== cacheEpoch) return false; if (present) installed = true; return present; }
  if (installed) return true; if (!modelCacheStorage()) return false;
  if (!installCheckPromise) { const ep = cacheEpoch; installCheckPromise = hasDownloadedImageModel().then(p => ep !== cacheEpoch ? false : (installed = p)).finally(() => { installCheckPromise = null; }); }
  return installCheckPromise;
}
export async function checkMeaningTextEncodingStatus(options = {}) { if (await resolveInstalledTextModel(options) && textEncodingDetail?.status === 'not-installed') textEncodingDetail = null; return getMeaningTextEncodingStatus(options); }
export async function initializeImageLearning({ requestDownload, storage = globalThis.localStorage, cacheStorage = modelCacheStorage(), enable = enableImageLearning, scheduleWarmup = scheduleImageModelWarmup } = {}) {
  const ep = cacheEpoch, present = await hasDownloadedImageModel(cacheStorage);
  if (ep !== cacheEpoch) return { installed, prompted: false, enabled: imageLearningEnabled(storage) };
  installed = present; const config = deviceConfig(storage);
  if (installed) {
    if (config.enabled !== false) { saveDeviceConfig({ enabled: true, prompted: true, downloadConsent: downloadConsent(storage) ? 'accepted' : 'not-requested' }, storage); if (!worker) { phase = 'idle'; message = 'Installed. Image suggestions will be scored locally.'; } queueModelWarmup({ storage }, scheduleWarmup); }
    emit(); return { installed: true, prompted: false, enabled: imageLearningEnabled(storage) };
  }
  if (config.enabled === true && downloadConsent(storage)) { saveDeviceConfig({ prompted: true, downloadConsent: 'accepted' }, storage); if (startupDownloadAllowed(storage)) queueModelWarmup({ storage, cachedOnly: false }, scheduleWarmup); return { installed: false, prompted: false, enabled: true }; }
  if (config.prompted || typeof config.enabled === 'boolean' || !requestDownload) return { installed: false, prompted: false, enabled: false };
  saveDeviceConfig({ enabled: false, prompted: true, downloadConsent: 'declined' }, storage);
  if (await requestDownload({ downloadMB: MODEL_DOWNLOAD_MB, capability: getImageModelCapability() })) { saveDeviceConfig({ enabled: true, downloadConsent: 'accepted' }, storage); await enable({ allowMetered: true, storage }); }
  emit(); return { installed, prompted: true, enabled: imageLearningEnabled(storage) };
}
export function getImageLearningStatus() {
  const h = driveSync.imageHistory, data = [...recentRecords.values()];
  return { enabled: imageLearningEnabled(), installed, phase, message, backend, downloadProgress, downloadMB: MODEL_DOWNLOAD_MB, meaningTextEncoding: getMeaningTextEncodingStatus(),
    labels: Math.max(h.count, mergeImageLearning(driveSync.getSettings().imageLearning).records.length), revision: cachedModel?.revision || 0, trainedLabels: cachedModel?.trainingDecisionIds?.length || 0, queued: 0,
    positiveLabels: h.summary?.positive || data.filter(r => r.label === 1).length, negativeLabels: h.summary?.negative || data.filter(r => r.label === 0 && r.kind !== 'comparison').length, comparisons: h.summary?.comparisons || data.filter(r => r.kind === 'comparison').length, historyWarning: h.error, trainingReport: training().report };
}
export async function getImageLearningTrainingData() {
  const records = await driveSync.getImageEvents();
  return { exportedAt: new Date().toISOString(), records: records.map(r => ({ ...r, labelValue: r.label, label: r.kind === 'comparison' ? 'less preferred' : r.label ? 'fits meaning' : 'wrong meaning' })), model: await training().current(), report: training().report };
}
export async function trainPersonalImageModel(options = {}) { const r = await training().train(options); cachedModel = await training().current(); emit(); return r; }
const cancelScheduledWarmup = () => { cancelStartupWarmup?.(); cancelStartupWarmup = null; };
function queueModelWarmup(options, schedule) {
  if (worker || cancelStartupWarmup || typeof Worker === 'undefined') return;
  const gen = workerGeneration;
  cancelStartupWarmup = schedule(() => { cancelStartupWarmup = null; if (gen !== workerGeneration || !imageLearningEnabled(options.storage) || worker || (options.cachedOnly === false && !startupDownloadAllowed(options.storage))) return; void warmImageLearning(options).catch(() => {}); });
}
function runInitLifecycle(options, { loadingMessage, cachedOnly, track, clearTextError = false }) {
  const gen = featureGeneration, lifecycle = {}, current = () => gen === featureGeneration && (lifecycle.workerGeneration === undefined || lifecycle.workerGeneration === workerGeneration) && imageLearningEnabled(options.storage);
  phase = 'loading'; message = loadingMessage; emit();
  const initOp = rpc('initialize', {}, { ...options, ...(cachedOnly !== undefined ? { cachedOnly } : {}), lifecycle });
  const op = initOp.then(async res => {
    if (!current() || !workerReady) return getImageLearningStatus();
    const model = await training().current(); if (!current() || !workerReady) return getImageLearningStatus();
    installed = true; workerReady = true; cachedModel = model; if (clearTextError && ['not-installed', 'error'].includes(textEncodingDetail?.status)) textEncodingDetail = null;
    phase = 'ready'; message = 'Local image scoring is ready.'; backend = res.backend; emit(); return getImageLearningStatus();
  }).catch(err => { if (current()) { phase = 'error'; message = err.message; emit(); } throw err; });
  return track(op, initOp);
}
export function warmImageLearning(options = {}) {
  if (!imageLearningEnabled(options.storage) || typeof Worker === 'undefined') return Promise.resolve(getImageLearningStatus());
  if (warmupPromise) return warmupPromise; if (worker && workerReady) return Promise.resolve(getImageLearningStatus());
  return runInitLifecycle(options, { loadingMessage: 'Preparing image suggestions…', cachedOnly: options.cachedOnly !== false, track: op => { const t = op.finally(() => { if (warmupPromise === t) warmupPromise = null; }); return warmupPromise = t; } });
}
function stopWorker(reason = 'The local image model was stopped.') {
  cancelScheduledWarmup(); workerGeneration++; workerReady = false; warmupPromise = null; activeInitializePromise = null; workerStorage = undefined;
  worker?.terminate(); worker = null; for (const h of helpers) h.terminate(); helpers = []; readyHelpers.clear(); rpcState.rejectAll(new Error(reason));
}
function imageDeviceProfile(env) {
  const c = Number(env.navigator?.hardwareConcurrency), m = Number(env.navigator?.deviceMemory), p = env.Capacitor?.getPlatform?.();
  return { cores: Number.isFinite(c) && c >= 1 ? Math.floor(c) : null, memoryGB: Number.isFinite(m) && m > 0 ? m : null, mobile: p === 'android' || p === 'ios' || env.navigator?.userAgentData?.mobile === true || /Android|iPhone|iPad|iPod/i.test(env.navigator?.userAgent || '') || (env.navigator?.platform === 'MacIntel' && Number(env.navigator?.maxTouchPoints) > 1) };
}
export function getImageModelCapability(env = globalThis) {
  const p = imageDeviceProfile(env), slow = ' Image matching may be slow, so adding a word can take longer while photos are checked.';
  if (!p.mobile) return { ...p, status: 'not-mobile', warning: '' };
  if ((p.memoryGB !== null && p.memoryGB < 6) || (p.cores !== null && p.cores < 4)) return { ...p, status: 'limited', warning: `This phone reports limited memory or CPU capacity.${slow}` };
  if (p.memoryGB === null || p.cores === null) return { ...p, status: 'unknown', warning: `We could not verify this phone’s memory and CPU capacity.${slow}` };
  return { ...p, status: 'supported', warning: '' };
}
export function inferencePlan(env = globalThis) {
  const p = imageDeviceProfile(env), cores = p.cores || 1, mem = p.memoryGB, budget = Math.max(1, Math.min(4, cores - 1));
  if (p.mobile) { const par = Number.isFinite(mem) && mem >= 6 && cores >= 4 ? 2 : 1; return env.crossOriginIsolated === true ? { workers: 1, threads: par } : { workers: par, threads: 1 }; }
  if (env.crossOriginIsolated === true) return { workers: 1, threads: budget };
  return { workers: Math.min(budget, Number.isFinite(mem) && mem > 0 ? Math.max(1, Math.floor(mem / 2)) : 2), threads: 1 };
}
const outstanding = target => { let n = 0; for (const it of rpcState.pending.values()) if (it.target === target) n++; return n; };
const leastBusy = () => [worker, ...helpers.filter(h => readyHelpers.has(h))].reduce((best, t) => outstanding(t) < outstanding(best) ? t : best);
function retireHelpers() {
  helpersDisabled = true; const retired = helpers; helpers = []; readyHelpers.clear(); for (const h of retired) h.terminate();
  for (const [id, item] of [...rpcState.pending]) {
    if (!retired.includes(item.target)) continue;
    if (!worker) { rpcState.clear(id)?.reject(new Error('Local image inference failed.')); continue; }
    item.target = worker; clearTimeout(item.timer); item.timer = setTimeout(item.onTimeout, item.timeoutMs);
    try { worker.postMessage({ ...item.message, role: undefined }); } catch (err) { settle({ id, error: err.message }, worker); }
  }
}
function settle(data, source) {
  const item = rpcState.pending.get(data.id); if (!item || item.target !== source) return;
  if (data.error && source !== worker && worker) { retireHelpers(); return; }
  rpcState.settle(data, source, { onSuccess: () => { workerReady = true; } });
}
function ensureVisionHelpers(candidateCount, exhaustive = false) {
  const plan = inferencePlan(), count = exhaustive ? plan.workers : Math.min(plan.workers, 2, Math.ceil(candidateCount / IMAGE_THUMBNAIL_BATCH_LIMIT));
  if (helpersDisabled || !worker || !workerReady || helpers.length || count <= 1 || typeof Worker === 'undefined') return;
  for (let i = 1; i < count; i++) try {
    const helper = createInferenceWorker('clip', { role: 'vision', slot: i }), initId = -rpcState.nextId();
    helper.onmessage = ({ data }) => { recordInferenceTimings(data.timings); if (data.type === 'model-cache') { void handleModelCacheRequest(helper, data); return; } if (!helpers.includes(helper) || data.type === 'status') return; if (data.id === initId) { data.error ? retireHelpers() : readyHelpers.add(helper); return; } settle(data, helper); };
    helper.onerror = () => { if (helpers.includes(helper)) retireHelpers(); };
    helpers.push(helper); helper.postMessage({ id: initId, type: 'initialize', role: 'vision', threads: 1, device: 'wasm', allowDownloads: false });
  } catch { retireHelpers(); return; }
}
function rpc(type, payload = {}, { signal, allowMetered = false, cachedOnly = false, storage, lifecycle } = {}) {
  if (typeof Worker === 'undefined') return Promise.reject(new Error('This browser cannot run the local image model.'));
  if (signal?.aborted) return Promise.reject(new Error('Image scoring was cancelled.'));
  const gen = featureGeneration; if (storage !== undefined) workerStorage = storage;
  const activeStorage = () => workerStorage === undefined ? globalThis.localStorage : workerStorage;
  if (type !== 'texts') cancelScheduledWarmup();
  if (!worker) {
    const active = worker = createInferenceWorker('clip');
    active.onmessage = ({ data }) => {
      if (worker !== active) return; recordInferenceTimings(data.timings);
      if (data.type === 'model-cache') { void handleModelCacheRequest(active, data); return; }
      if (data.type === 'status') { backend = data.backend || backend; if (data.phase === 'ready') { installed = true; workerReady = true; } if (imageLearningEnabled(activeStorage())) { phase = data.phase || phase; message = data.message || message; emit(data); } return; }
      settle(data, active);
    };
    active.onerror = () => {
      if (worker !== active) return; const errMsg = 'Local image inference failed. Metadata search is still available.';
      if (imageLearningEnabled(activeStorage())) { phase = 'error'; message = errMsg; } else { phase = 'off'; message = 'Local image scoring is off. You can enable it again in Settings.'; }
      stopWorker(errMsg); emit();
    };
  }
  if (lifecycle) lifecycle.workerGeneration = workerGeneration;
  const target = type === 'image' && helpers.length ? leastBusy() : worker, isHelper = target !== worker, conn = globalThis.navigator?.connection;
  return rpcState.send(target, {}, {
    signal, timeoutMs: isHelper ? 30_000 : type === 'initialize' && !cachedOnly ? 15 * 60_000 : 180_000, cancelMessage: 'Image scoring was cancelled.',
    rawMessage: id => ({ id, type, payload, device: preferCPU || isHelper ? 'wasm' : 'auto', threads: inferencePlan().threads, allowDownloads: !isHelper && !cachedOnly && downloadConsent(storage) && (allowMetered || !(conn?.saveData || conn?.type === 'cellular')), ...(isHelper ? { role: 'vision' } : {}) }),
    onTimeout: (_id, item) => { if (item.target !== worker) { retireHelpers(); return; } const msg = 'The local model timed out. Try again on a reliable connection.', on = imageLearningEnabled(activeStorage()); if (on) { phase = 'error'; message = msg; } stopWorker(msg); if (on) emit(); }
  }).catch(err => {
    if (gen === featureGeneration && !signal?.aborted && err.backendFailure && !preferCPU) { preferCPU = true; stopWorker('Switching to CPU inference.'); return rpc(type, payload, { signal, allowMetered, cachedOnly, storage, lifecycle }); }
    throw err;
  });
}
export async function enableImageLearning(options = {}) {
  downloadProgress = null;
  if (options.device) { if (!['auto', 'wasm'].includes(options.device)) throw new Error('Unsupported inference backend.'); featureGeneration++; stopWorker(); preferCPU = options.device === 'wasm'; }
  saveDeviceConfig({ enabled: true, prompted: true, downloadConsent: options.download === false && !downloadConsent(options.storage) ? 'not-requested' : 'accepted' }, options.storage);
  return runInitLifecycle(options, { loadingMessage: installed ? 'Loading the installed image model…' : 'Downloading the local image model…', clearTextError: true, track: (op, initOp) => { activeInitializePromise = initOp; return op.finally(() => { if (activeInitializePromise === initOp) activeInitializePromise = null; }); } });
}
export function disableImageLearning() {
  resetInferenceWorkers('clip'); featureGeneration++; training().stop(); saveDeviceConfig({ enabled: false, prompted: true }); stopWorker();
  textEncodingDetail = null; phase = 'off'; message = 'Local image scoring is off. You can enable it again in Settings.'; emit();
}
export async function clearImageModelDownloads() {
  cacheEpoch++; disableImageLearning(); await modelCacheStorage()?.delete(CLIP_CACHE);
  installed = false; textEncodingDetail = null; saveDeviceConfig({ downloadConsent: 'declined' }); emit();
  if (globalThis.indexedDB) await new Promise((res, rej) => { const r = indexedDB.deleteDatabase(VECTOR_DB); r.onsuccess = res; r.onerror = () => rej(new Error('Could not clear image vectors.')); r.onblocked = () => rej(new Error('Close other KeepVocab windows before clearing model data.')); });
}
export async function resetImagePreferences() {
  training().stop(); cachedModel = null; recentRecords.clear(); await feedbackQueue.catch(() => {});
  const records = await driveSync.getImageEvents(), resetAt = new Date(records.reduce((l, r) => Math.max(l, Date.parse(r.updatedAt) || 0), Date.now()) + 1).toISOString();
  driveSync.updateSettings({ imageLearning: { version: 1, resetAt, records: [] } });
  await driveSync.imageHistory.merge([], resetAt); await driveSync.imageHistory.saveModel(null); await driveSync.imageHistory.writeState?.('invariantHead', null);
  globalThis.localStorage?.removeItem(MODEL_KEY); emit();
}

const fingerprint = w => JSON.stringify([String(w.word || '').trim().toLowerCase(), String(w.partOfSpeech || '').trim().toLowerCase(), String(w.sourceDefinition || w.definition || '').replace(/\s+/g, ' ').trim()]);
const VISUAL_FAMILIES = ['animal mammal creature species feline felidae canine canidae bird fish insect reptile pet predator carnivore carnivorous herbivore wildlife fauna beast domestic domesticate domesticated kitten puppy'.split(' '), 'plant tree flower shrub bush herb flora leaf blossom botanical'.split(' ')];
const normalizeVisualToken = t => { const s = t.replace(/(?:ing|ed|es|s)$/, ''); for (let i = 0; i < VISUAL_FAMILIES.length; i++) if (VISUAL_FAMILIES[i].includes(t) || VISUAL_FAMILIES[i].includes(s)) return `@family_${i}`; return s.length >= 3 ? s : t; };
const contentTokens = text => new Set(String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter(t => t.length > 3 && !/^(?:that|this|with|from|into|have|having|make|made|used|very|more|most|some|such|when|where|which|while|person|something|someone|term|terms|relating)$/.test(t)).map(normalizeVisualToken));
const sharesVisualDefinitionTokens = (cand, target) => /^(?:\([^)]*\)\s*)*(?:terms|senses|meanings|uses) relating to\b/i.test(String(cand || '').trim()) || (() => { const a = contentTokens(cand), b = contentTokens(target); return a.size > 0 && b.size > 0 && ([...a].some(t => t.startsWith('@family_') && b.has(t)) || [...a].filter(t => b.has(t)).length / Math.min(a.size, b.size) >= 0.4); })();
export const stripNegatedClauses = text => { const raw = String(text || '').trim(), stripped = raw.replace(/(?:,|;|\s+—|\s+-)\s*(?:not|never|rather than|instead of|without)\s+[^,;.]+/gi, '').replace(/\s+/g, ' ').trim(); return stripped.length >= 4 ? stripped : raw; };
export function imageClipPrompts(word, options = {}) {
  const rawDef = options.wordPrompt ? word.sourceDefinition || word.definition : word.definition || word.sourceDefinition, selected = `A photo illustrating ${word.word} (${word.partOfSpeech || 'word'}): ${stripNegatedClauses(rawDef)}`;
  const rawScenes = [...new Set([...(options.extraQueries || []), ...(options.scenes || []), ...(word.imageScenes?.scenes || [])].map(s => String(s).trim()).filter(Boolean))].slice(0, MAX_IMAGE_CANDIDATES);
  if (options.wordPrompt && word.word && !rawScenes.length) rawScenes.push(word.word);
  const scenes = rawScenes.map(s => `A photo of ${s}`), contrasts = [...new Set([...(options.contrasts || []), ...(word.imageScenes?.contrasts || [])].map(s => String(s).trim()).filter(Boolean))].slice(0, 3).map(s => `A photo of ${s}`);
  const alts = contrasts.length ? [] : [...new Set([...(options.otherDefinitions || []), ...(word.otherDefinitions || [])])].filter(v => v && v !== word.definition && v !== word.sourceDefinition && !sharesVisualDefinitionTokens(v, rawDef)).slice(0, 8).map(v => `A photo illustrating ${word.word}: ${v}`);
  return { scenes: rawScenes, texts: [selected, ...scenes, ...alts, ...contrasts, 'Text, a logo, a diagram, a screenshot or a document.'].map(t => t.slice(0, 2000)), sceneCount: scenes.length, alternativeCount: alts.length + contrasts.length, contrastSource: contrasts.length ? 'explicit' : alts.length ? 'dictionary' : null };
}
export function targetGatedCosine(imageVector, targetVector) {
  const rawCos = cosine(imageVector, targetVector);
  if (!Array.isArray(imageVector) || !Array.isArray(targetVector) || imageVector.length !== targetVector.length || !imageVector.length) return rawCos;
  const dim = targetVector.length; let maxAbs = 0, gDot = 0, gImg = 0, gTgt = 0;
  for (let i = 0; i < dim; i++) if (Math.abs(targetVector[i]) > maxAbs) maxAbs = Math.abs(targetVector[i]);
  if (maxAbs > 0.5) return rawCos;
  const scale = Math.sqrt(dim);
  for (let i = 0; i < dim; i++) { const v = imageVector[i], t = targetVector[i], w = 0.5 + 0.5 * scale * Math.abs(t); gDot += w * v * t; gImg += w * v * v; gTgt += w * t * t; }
  return 0.65 * rawCos + 0.35 * (gDot / Math.sqrt(Math.max(1e-12, gImg) * Math.max(1e-12, gTgt)));
}
export function semanticScores(image, texts, sceneCount, altCount, wInv = null, similarity = cosine) {
  const vBlend = Array.isArray(image) ? image : image.vector, vFull = Array.isArray(image?.fullVector) ? image.fullVector : vBlend, vCrop = Array.isArray(image?.cropVector) ? image.cropVector : vBlend;
  const multi = vFull !== vCrop, sceneSlice = texts.slice(1, 1 + sceneCount), direct = similarity(vBlend, texts[0]);
  const maxScene = v => sceneCount ? Math.max(...sceneSlice.map(t => similarity(v, t))) : similarity(v, texts[0]);
  const scene = sceneCount ? maxScene(vBlend) : direct, cropProminence = multi ? maxScene(vCrop) - maxScene(vFull) : 0;
  const selected = 0.7 * direct + 0.3 * scene + (multi ? 0.15 * Math.max(-0.08, Math.min(0.12, cropProminence)) : 0);
  const contrast = altCount ? Math.max(...texts.slice(1 + sceneCount, 1 + sceneCount + altCount).map(t => similarity(vBlend, t))) : null, margin = contrast === null ? 0 : selected - contrast, unwanted = cosine(vBlend, texts.at(-1));
  const bgClutter = multi && Array.isArray(wInv?.uBg) && wInv.uBg.length === vFull.length ? vFull.reduce((s, v, i) => s + (v - vCrop[i]) * wInv.uBg[i], 0) : 0;
  return { selected, contrast, margin, unwanted, cropProminence, bgClutter, cosine: scene, score: selected + (contrast === null ? 0 : 0.6 * margin) - 0.25 * Math.max(0, unwanted) - (multi ? 0.15 * Math.max(0, bgClutter) : 0) };
}
function scoreEmbeddedImage(item, model, semanticFilter) {
  const features = preferenceFeatures(item.vector, item.semantic), inv = invariantRankingScore(model?.wInv, item.rankingEvidence), passes = passesImageSemanticGate(item.semantic);
  if (semanticFilter && !passes) return { ...item, features, probability: .5, uncertain: true, belowThreshold: true, score: inv ?? item.semantic.score ?? item.semantic.cosine ?? item.semantic.selected };
  let score = inv, probability = inv;
  if (inv === null) {
    if (item.meaningFeatures && model?.role !== 'semantic' && isCurrentPersonalizer(model)) { const enc = encodeFullFeatures(features), p = personalizerScore(model, enc, item.meaningFeatures); probability = 1 / (1 + Math.exp(-8 * (p - personalizerScore(null, enc, item.meaningFeatures)))); if (!model.invariantOnly) score = p; }
    else probability = preferenceProbability(model, features);
    score ??= item.semantic.score + 0.12 * Math.min(1, (model?.trainedLabels || 0) / 64) * (item.semantic.margin < 0 ? Math.min(0, probability - 0.5) : probability - 0.5);
  }
  return { ...item, features, probability, uncertain: !passes || (inv !== null && Math.abs(inv - 0.5) < 0.18) || (item.semantic.contrastSource !== 'dictionary' && item.semantic.contrast !== null && item.semantic.margin < IMAGE_SEMANTIC_FILTER.closeContrastMargin), score };
}
function orderScoredImages(items, { fallbackLimit = 0, keepRejected = false } = {}) {
  const sorted = [...items].sort((a, b) => b.score - a.score || a.index - b.index), eligible = sorted.filter(i => !i.belowThreshold);
  const fallback = fallbackLimit > 0 && (keepRejected || !eligible.length) ? sorted.filter(i => i.belowThreshold && Number.isFinite(i.score)).slice(0, Math.min(MAX_IMAGE_CANDIDATES, fallbackLimit)) : [];
  if (keepRejected) return [...eligible, ...fallback];
  const sel = []; for (const c of eligible) if (!sel.some(i => cosine(i.vector, c.vector) > 0.97)) sel.push(c);
  return [...sel, ...fallback];
}
export const rankEmbeddedImages = (items, model = null, options = {}) => orderScoredImages(items.map((item, index) => ({ ...scoreEmbeddedImage(item, model, options.semanticFilter), index })), options);

async function awaitWarmup(signal) {
  while (warmupPromise || activeInitializePromise) {
    signal?.throwIfAborted(); const p = warmupPromise || activeInitializePromise;
    await new Promise((res, rej) => { const a = () => rej(signal?.reason || new Error('Meaning text encoding was cancelled.')); signal?.addEventListener('abort', a, { once: true }); p.then(v => { signal?.removeEventListener('abort', a); res(v); }, e => { signal?.removeEventListener('abort', a); rej(e); }); });
  }
}
export async function encodeDefinitionTextsDetailed(texts, options = {}) {
  const rec = d => { textEncodingDetail = d; options.onStatus?.(d); return d; };
  const cancel = (r = options.signal?.reason?.message || 'Meaning text encoding was cancelled.') => rec({ ...getMeaningTextEncodingStatus(options), ok: false, status: 'cancelled', reason: r, message: r, vectors: null });
  if (typeof Worker === 'undefined') return rec({ ...getMeaningTextEncodingStatus(options), ok: false, vectors: null });
  if (options.signal?.aborted) return cancel();
  const inputTexts = Array.isArray(texts) ? texts : [], gen = featureGeneration;
  try { await awaitWarmup(options.signal); } catch (e) { const r = e?.message || 'Local model initialization failed.'; return options.signal?.aborted ? cancel(e?.message) : rec({ ...getMeaningTextEncodingStatus(options), ok: false, status: gen !== featureGeneration ? 'cancelled' : 'error', reason: r, message: r, vectors: null }); }
  if (options.signal?.aborted) return cancel();
  const modelInstalled = await resolveInstalledTextModel(options); if (options.signal?.aborted) return cancel();
  if (!modelInstalled) { if (!options.cacheStorage) installed = false; const b = getMeaningTextEncodingStatus(options); return rec({ ...b, ok: false, available: false, status: 'not-installed', installed: false, ready: false, reason: b.message, vectors: null }); }
  if (!inputTexts.length) return rec({ ...getMeaningTextEncodingStatus(options), ok: true, status: workerReady ? 'ready' : 'installed', reason: '', vectors: [] });
  const vectors = [];
  try {
    for (let s = 0; s < inputTexts.length; s += 20) { options.signal?.throwIfAborted(); if (gen !== featureGeneration) return cancel('The local image model was stopped.'); const batch = await rpc('texts', { texts: inputTexts.slice(s, s + 20) }, { ...options, allowMetered: false, cachedOnly: true }); options.signal?.throwIfAborted(); vectors.push(...batch); }
  } catch (e) {
    if (options.signal?.aborted) return cancel(e?.message);
    if (gen !== featureGeneration && /stopped/i.test(e?.message || '')) return cancel(e.message);
    const missing = /missing|not installed/i.test(e?.message || ''), reason = e?.message || 'Local meaning text encoding failed.'; if (missing && !options.cacheStorage) installed = false;
    return rec({ ...getMeaningTextEncodingStatus(options), ok: false, available: !missing, status: missing ? 'not-installed' : 'error', installed: missing ? false : installed, ready: Boolean(worker && workerReady), reason, message: reason, vectors: null });
  }
  return rec({ ...getMeaningTextEncodingStatus(options), ok: true, available: true, status: 'ready', installed: true, ready: true, reason: '', vectors });
}
export async function encodeDefinitionTexts(texts, options = {}) { options.signal?.throwIfAborted(); const r = await encodeDefinitionTextsDetailed(texts, options); options.signal?.throwIfAborted(); return r.ok ? r.vectors : null; }

export async function rankImagesLocally(word, candidates, options = {}) {
  if (!imageLearningEnabled(options.storage) || !candidates.length) return candidates;
  candidates = imageEvaluationCandidates(candidates, options.page, imageCandidateBudget(options), options.candidateLimitPerPrompt); if (!candidates.length) return [];
  const scoringLimit = Math.min(candidates.length, Math.max(1, Math.min(MAX_IMAGE_CANDIDATES, Number(options.localCandidateLimit) || IMAGE_SEMANTIC_FILTER.candidatePoolSize)));
  candidates = candidates.slice(0, scoringLimit);
  const defer = options.deferImageScoring && options.imageScoringSession && scoringLimit > INITIAL_IMAGE_CANDIDATES;
  if (defer) { const fp = imageEvaluationCandidates(candidates, options.page, INITIAL_IMAGE_CANDIDATES), urls = new Set(fp.map(i => i.url)); candidates = [...fp, ...candidates.filter(i => !urls.has(i.url))]; }
  const session = options.imageScoringSession || createImageScoringSession(), stageTimings = createInferenceTimings('clip'), finishRanking = stageTimings.measure.start('image-ranking', { batch: defer ? INITIAL_IMAGE_CANDIDATES : scoringLimit });
  const gen = featureGeneration, lifecycle = {}, inference = { ...options, lifecycle }; let deferredSignal, job;
  const current = () => !deferredSignal?.aborted && !session.closed && gen === featureGeneration && imageLearningEnabled(options.storage) && !options.signal?.aborted && (lifecycle.workerGeneration === undefined || lifecycle.workerGeneration === workerGeneration);
  const scoreSignal = () => deferredSignal && options.signal ? AbortSignal.any([deferredSignal, options.signal]) : deferredSignal || options.signal;
  try {
    if (warmupPromise) { try { await warmupPromise; } catch { return []; } if (!current() || !workerReady) return []; }
    const prompt = imageClipPrompts(word, options); ensureVisionHelpers(scoringLimit, options.exhaustiveScoring);
    const [texts, model] = await Promise.all([rpc('texts', { texts: prompt.texts }, inference), training().current()]);
    if (!current() || !workerReady) return [];
    ensureVisionHelpers(scoringLimit, options.exhaustiveScoring);
    const meaningFeatures = encodeMeaning(texts[0]), meanVec = vs => vs.length ? normalizedVector(vs.reduce((a, v) => a.map((x, i) => x + v[i]), Array(texts[0].length).fill(0))) : null;
    const sceneVector = meanVec(texts.slice(1, 1 + prompt.sceneCount)) || texts[0], contrastVector = meanVec(texts.slice(1 + prompt.sceneCount, 1 + prompt.sceneCount + prompt.alternativeCount));
    const items = [], sense = fingerprint(word), positions = new Map(candidates.map((c, i) => [c.url, i])), settled = new Set(), unchecked = new Map();
    if (!current()) return []; cachedModel = model;
    const step = Math.max(IMAGE_THUMBNAIL_BATCH_LIMIT, 2 * (1 + helpers.length)), thumbOpts = lim => ({ ...options, signal: scoreSignal(), thumbnailCache: session.thumbnailCache, limit: lim, preferOriginal: false, timeoutMs: options.timeoutMs || 2800 });
    const prepareBatch = (start, waveEnd) => { if (start >= waveEnd) return null; const end = Math.min(start + step, waveEnd), gs = []; for (let off = start; off < end; off += IMAGE_THUMBNAIL_BATCH_LIMIT) gs.push(prepareImageThumbnails(candidates.slice(off, Math.min(off + IMAGE_THUMBNAIL_BATCH_LIMIT, end)), thumbOpts(IMAGE_THUMBNAIL_BATCH_LIMIT))); return stageTimings.measure('thumbnail-prepare', () => Promise.all(gs).then(r => r.flat()), { batch: end - start }); };
    const keepUnchecked = async c => { if (options.keepRejected && current() && (!options.checkUncheckedImage || await options.checkUncheckedImage(c, scoreSignal())) && current()) unchecked.set(c.url, c); };
    const embedThumbnail = async thumb => {
      const emb = await session.embed(thumb.blob, `${CLIP_TAG}:${IMAGE_PREPROCESSING}:dual-view:${featureGeneration}:${workerGeneration}`, () => rpc('image', { blob: thumb.blob, multiView: true }, { ...inference, signal: scoreSignal() })).catch(e => { if (!options.keepRejected && (e?.backendFailure || !current())) throw e; return null; });
      if (!emb || !current() || !workerReady) { if (options.keepRejected) unchecked.set(thumb.candidate.url, thumb.candidate); return; }
      const vector = Array.isArray(emb) ? emb : emb.vector, semantic = semanticScores(emb, texts, prompt.sceneCount, prompt.alternativeCount); semantic.contrastSource = prompt.contrastSource;
      const scored = scoreEmbeddedImage({ candidate: thumb.candidate, vector, meaningFeatures, rankingEvidence: { encoder: CLIP_TAG, full: emb.fullVector || vector, crop: emb.cropVector || vector, baselineScore: semantic.score, meaning: texts[0], scene: sceneVector, contrast: contrastVector, unwanted: texts.at(-1) }, semantic }, model, true);
      scored.index = positions.get(thumb.candidate.url); scored.encodedFeatures = encodeFullFeatures(scored.features); items.push(scored);
    };
    const snapshot = (pending = true) => [
      ...orderScoredImages(items, { fallbackLimit: MAX_IMAGE_CANDIDATES, keepRejected: options.keepRejected }).map(i => ({ ...i.candidate, ml: { model: CLIP_TAG, sense, features: i.encodedFeatures, meaningFeatures, preprocessing: IMAGE_PREPROCESSING, scenes: prompt.scenes, ...(job ? { reviewJob: job.key } : {}), screening: 'scored', rankingEvidence: i.rankingEvidence, belowThreshold: Boolean(i.belowThreshold), uncertain: Boolean(i.uncertain), cosine: i.semantic.cosine, selected: i.semantic.selected, contrast: i.semantic.contrast, contrastSource: i.semantic.contrastSource, margin: i.semantic.margin, unwanted: i.semantic.unwanted, cropProminence: i.semantic.cropProminence ?? 0, preference: i.probability, trainedLabels: model?.trainedLabels || 0, trainedComparisons: model?.trainedComparisons || 0, trainedPositiveLabels: model?.trainedPositiveLabels || 0, trainedNegativeLabels: model?.trainedNegativeLabels || 0, score: i.score } })),
      ...[...unchecked.values()].map(c => ({ ...c, ml: { reviewJob: job?.key, screening: 'not-scored', uncertain: true } })),
      ...(pending ? candidates.filter(c => !settled.has(c.url)).map(c => ({ ...c, ml: { screening: 'pending', reviewJob: job?.key } })) : [])
    ];
    const initialCount = defer ? INITIAL_IMAGE_CANDIDATES : scoringLimit; let nextBatch = prepareBatch(0, initialCount);
    for (let off = 0; off < initialCount; off += step) {
      if (!current()) return []; const prepared = nextBatch; nextBatch = prepareBatch(off + step, initialCount); const thumbs = await prepared; if (!current()) return [];
      const urls = new Set(thumbs.map(t => t.candidate.url)), missing = candidates.slice(off, Math.min(off + step, initialCount)).filter(c => !urls.has(c.url));
      await Promise.all([...thumbs.map(embedThumbnail), ...missing.map(keepUnchecked)]); if (!current() && !options.keepRejected) return [];
    }
    candidates.slice(0, initialCount).forEach(c => settled.add(c.url));
    if (defer && current()) {
      job = session.defer(async publish => {
        const fin = stageTimings.measure.start('image-ranking', { batch: scoringLimit - initialCount });
        try {
          for (let off = initialCount; off < scoringLimit && current(); off += step) await Promise.all(candidates.slice(off, off + step).map(async c => {
            try { const [thumb] = await stageTimings.measure('thumbnail-prepare', () => prepareImageThumbnails([c], thumbOpts(1)), { batch: 1 }); if (thumb && current()) await embedThumbnail(thumb); else await keepUnchecked(c); }
            catch {} finally { settled.add(c.url); if (current()) publish(snapshot()); }
          }));
        } finally {
          if (settled.size < scoringLimit && !deferredSignal.aborted && !options.signal?.aborted && !session.closed) publish(snapshot(false));
          if (current()) { phase = 'ready'; message = `${items.length} image suggestions scored locally.`; emit(); }
          fin(); recordInferenceTimings(stageTimings.drain());
        }
      });
      deferredSignal = job.signal; return snapshot();
    }
    phase = 'ready'; message = `${items.length} image suggestions scored locally.`; emit(); return snapshot(false);
  } catch (err) { if (current()) { phase = 'error'; message = `${err.message} Image screening could not finish.`; emit(); } return []; }
  finally { finishRanking(); recordInferenceTimings(stageTimings.drain()); if (!options.imageScoringSession) session.clear(); }
}

const imageRecordIds = (word, img) => { const s = fingerprint(word); return Promise.all([...new Set([img?.sourceUrl, img?.url].map(v => String(v || '').trim()).filter(Boolean))].map(k => sha256Hex(JSON.stringify([s, k])))); };
export function recordImagePreference(word, action, image, { preferredImage, decisionId, feedbackReason } = {}) {
  if (!['good', 'wrong', 'less-preferred'].includes(action) || !image || !imageLearningEnabled() || (action === 'less-preferred' && !preferredImage?.url)) return Promise.resolve({ recorded: false, reason: 'No training choice.' });
  return feedbackQueue = feedbackQueue.catch(() => {}).then(async () => {
    await driveSync.archiveLegacyImageLearning(); const ids = await imageRecordIds(word, image); if (!ids.length) return { recorded: false, reason: 'No photo available.' };
    const featuresFor = async (photo, keys) => {
      const existing = photo.ml?.model === CLIP_TAG && photo.ml.sense === fingerprint(word) ? photo.ml : null;
      if (existing?.preprocessing === IMAGE_PREPROCESSING && existing.meaningFeatures) return existing;
      const prev = await driveSync.imageHistory.latest(keys[0]); if (prev?.encoder === CLIP_TAG && prev.meaningFeatures && prev.preprocessing === IMAGE_PREPROCESSING) return { ...prev, model: CLIP_TAG };
      const ranked = (await rankImagesLocally(word, [photo]))[0];
      return ranked?.ml?.model === CLIP_TAG && ranked.ml.sense === fingerprint(word) ? ranked.ml : prev?.encoder === CLIP_TAG && prev.features ? prev : existing;
    };
    const ml = await featuresFor(image, ids); try { decodeFeatures(ml?.features); } catch { return { recorded: false, reason: 'Image pixels were unavailable; choice was not fabricated.' }; }
    let key = ids[0], preferred = null;
    if (action === 'less-preferred') {
      const prefIds = await imageRecordIds(word, preferredImage); if (!prefIds.length || prefIds.some(id => ids.includes(id))) return { recorded: false, reason: 'Two different photos are needed.' };
      preferred = await featuresFor(preferredImage, prefIds); try { decodeFeatures(preferred?.features); } catch { return { recorded: false, reason: 'Comparison pixels were unavailable.' }; }
      key = `comparison:${[ids[0], prefIds[0]].sort().join(':')}`;
    }
    const prev = await driveSync.imageHistory.latest(key), label = action === 'good' ? 1 : 0;
    if (prev && (!decisionId || prev.decisionId === decisionId) && prev.label === label && prev.features === ml.features && (prev.preferredFeatures || '') === (preferred?.features || '')) return { recorded: false, reason: 'This choice was already saved.' };
    const model = await training().current(), meaningId = await sha256Hex(fingerprint(word)), updatedAt = new Date(Math.max(Date.now(), Date.parse(prev?.updatedAt || '') + 1 || 0, Date.parse(driveSync.imageHistory.resetAt || '') + 1 || 0)).toISOString();
    const record = { task: 'preference', id: crypto.randomUUID(), key, decisionId: decisionId || crypto.randomUUID(), meaningId, updatedAt, label, features: ml.features, ...(preferred ? { kind: 'comparison', preferredFeatures: preferred.features } : {}), encoder: CLIP_TAG, preprocessing: ml.preprocessing || 'legacy-center-crop', ...(ml.meaningFeatures ? { meaningFeatures: ml.meaningFeatures } : {}), ...(ml.rankingEvidence ? { rankingEvidence: ml.rankingEvidence } : {}), ...(feedbackReason === 'background' && action === 'wrong' ? { feedbackReason } : {}), context: { word: word.word, definition: word.sourceDefinition || word.definition, scenes: ml.scenes || word.imageScenes?.scenes || [], imageUrl: image.url, sourceUrl: image.sourceUrl, preferredUrl: preferredImage?.url }, predictions: preferred && ml.meaningFeatures ? [null, model].filter((m, i) => i === 0 || m).map(m => ({ revision: m?.revision || 0, chosenScore: personalizerScore(m, preferred.features, ml.meaningFeatures), alternativeScore: personalizerScore(m, ml.features, ml.meaningFeatures) })) : [] };
    await driveSync.appendImageEvent(record); recentRecords.set(record.id, record); if (recentRecords.size > 128) recentRecords.delete(recentRecords.keys().next().value);
    training().request(); emit(); return { recorded: true, trained: false, reason: 'Photo choice saved.' };
  });
}
