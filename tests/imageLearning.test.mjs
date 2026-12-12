import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { MemoryStorage, driveSync } from '../js/services/driveSync.js?v=18908';
import { initializeImageLearning, warmImageLearning, enableImageLearning, disableImageLearning, clearImageModelDownloads, getImageLearningStatus, checkMeaningTextEncodingStatus, encodeDefinitionTextsDetailed, encodeDefinitionTexts, hasDownloadedImageModel, imageLearningEnabled, inferencePlan, rankImagesLocally, scheduleImageModelWarmup, subscribeImageLearning } from '../js/services/imageLearning.js?v=18908';
import { inferenceQueue, createInferenceTimings } from '../js/services/inferenceRuntime.js';
import { mountImageReview } from '../js/components/ImageReview.js';
import { findRelevantImages } from '../js/services/imageSearch.js?v=18908';
import { normalizedVector } from '../js/services/imagePreferences.js';
import { IMAGE_PREPROCESSING } from '../js/services/imagePersonalizer.js';
import { createImageScoringSession } from '../js/services/imagePixels.js';
import * as clipConfig from '../js/ml/clipConfig.js';
import { withGlobals } from './helpers/testEnv.mjs';

const { CLIP_TAG, CLIP_DIMENSION, CLIP_CACHE, CLIP_MODEL_BASE, CLIP_DOWNLOAD_URLS, CLIP_RUNTIME_URLS, CLIP_TEXT_DTYPE, CLIP_VISION_DTYPE } = clipConfig;
const CONFIG_KEY = 'keepvocab_image_learning_device_v1';
const WORKER_SRC = readFileSync(new URL('../scripts/clip-worker.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
const basis = axis => Array.from({ length: CLIP_DIMENSION }, (_, i) => Number(i === axis));
const bankWord = { id: 'river', word: 'bank', definition: 'Land beside a river.', partOfSpeech: 'noun' };
const runWord = { id: 'run', word: 'run', definition: 'Move quickly on foot.', partOfSpeech: 'verb' };
const riverPhoto = { url: 'https://images.example/river.jpg', title: 'A river bank' };
const foxPhoto = { url: 'https://images.example/running-fox.jpg', title: 'A fox running' };
const imgResp = (body = 'image pixels') => new Response(body, { headers: { 'content-type': 'image/jpeg' } });
const decode64 = async () => ({ width: 64, height: 64 });

class MiniReview {
  innerHTML = ''; listeners = new Map();
  addEventListener(type, cb) { this.listeners.set(type, cb); }
  removeEventListener(type, cb) { if (this.listeners.get(type) === cb) this.listeners.delete(type); }
  contains() { return true; }
  click(action) { return this.listeners.get('click')?.({ target: { closest: () => ({ dataset: { imageReviewAction: action, imageReviewIndex: '0', imageReviewCandidate: '0' } }) } }); }
}

function cachedFiles(urls = CLIP_DOWNLOAD_URLS) {
  const entries = new Map(urls.map(u => [u, new Response('cached', { headers: { 'content-length': '6' } })]));
  return {
    keys: async () => (entries.size ? [CLIP_CACHE] : []),
    delete: async name => { if (name === CLIP_CACHE) entries.clear(); return true; },
    open: async () => ({ keys: async () => [...entries.keys()], match: async u => entries.get(u)?.clone(), put: async (u, r) => entries.set(u, r) }),
  };
}

function setupRuntime(t, { config = { enabled: true, downloadConsent: 'accepted' }, navigator = { hardwareConcurrency: 2, onLine: true }, caches = cachedFiles(), autoInit = true, fakeTimers = false } = {}) {
  t.mock.getter(globalThis, 'navigator', () => navigator);
  const storage = new MemoryStorage(), workers = [], scheduled = [], timers = new Map(), delays = [], cleanup = [];
  let now = 0, nextId = 0;
  const patch = { localStorage: storage, caches };
  if (fakeTimers) {
    patch.setTimeout = (cb, delay) => { const id = ++nextId; delays.push(delay); timers.set(id, { cb, at: now + delay }); return id; };
    patch.clearTimeout = id => timers.delete(id);
  }
  patch.Worker = class {
    constructor(url, options) { Object.assign(this, { url, options, messages: [], terminated: false }); workers.push(this); }
    postMessage(data) {
      this.messages.push(data);
      if (data.type === 'cancel' || (data.type === 'initialize' && !autoInit)) return;
      queueMicrotask(() => this.answer(data));
    }
    answer(data = this.messages.at(-1), response = {}) {
      if (this.terminated) return;
      const result = data.type === 'initialize' ? { backend: data.device === 'auto' ? 'webgpu' : 'wasm' }
        : data.type === 'texts' ? data.payload.texts.map((_, i) => basis(i ? 1 : 0)) : basis(0);
      this.onmessage?.({ data: { id: data.id, result, ...response } });
    }
    status(detail) { this.onmessage?.({ data: { type: 'status', ...detail } }); }
    terminate() { this.terminated = true; }
  };
  withGlobals(t, patch);
  disableImageLearning();
  storage.setItem(CONFIG_KEY, JSON.stringify(config));
  storage.setItem('keepvocab_image_candidate_budget', '9');
  const scheduleWarmup = callback => { const job = { callback, cancelled: false }; scheduled.push(job); return () => { job.cancelled = true; }; };
  t.after(() => { for (const fn of cleanup) fn(); disableImageLearning(); });
  return {
    storage, workers, scheduled, timers, delays, cleanup, scheduleWarmup,
    initialize: opts => initializeImageLearning({ storage, cacheStorage: caches, scheduleWarmup, ...opts }),
    tick(ms) { now += ms; for (const [id, item] of [...timers]) if (item.at <= now) { timers.delete(id); item.cb(); } },
  };
}

test('mobile inference plan, chooser isolation, lazy install, bounded pools, multi-worker fanout, fallback, and progressive scoring', async t => {
  const android = { userAgent: 'Mozilla/5.0 (Linux; Android 16)', hardwareConcurrency: 8 };
  for (const deviceMemory of [undefined, 0, 2, 4]) {
    assert.deepEqual(inferencePlan({ navigator: { ...android, deviceMemory } }), { workers: 1, threads: 1 });
    assert.deepEqual(inferencePlan({ navigator: { ...android, deviceMemory }, crossOriginIsolated: true }), { workers: 1, threads: 1 });
  }
  assert.deepEqual([
    inferencePlan({ navigator: { ...android, deviceMemory: 8 } }),
    inferencePlan({ navigator: { ...android, deviceMemory: 8 }, crossOriginIsolated: true }),
    inferencePlan({ navigator: { ...android, deviceMemory: 8, hardwareConcurrency: 2 } }),
    inferencePlan({ navigator: { hardwareConcurrency: 8, userAgent: 'iPhone' } }),
    inferencePlan({ navigator: { hardwareConcurrency: 8, platform: 'MacIntel', maxTouchPoints: 5 } }),
    inferencePlan({ navigator: { hardwareConcurrency: 8 }, Capacitor: { getPlatform: () => 'android' } }),
    inferencePlan({ navigator: { hardwareConcurrency: 8, deviceMemory: 8, userAgentData: { mobile: true } } }),
  ], [{ workers: 2, threads: 1 }, { workers: 1, threads: 2 }, { workers: 1, threads: 1 }, { workers: 1, threads: 1 }, { workers: 1, threads: 1 }, { workers: 1, threads: 1 }, { workers: 2, threads: 1 }]);

  const env = setupRuntime(t, { caches: cachedFiles([]) });
  await env.initialize();
  assert.deepEqual([getImageLearningStatus().enabled, getImageLearningStatus().installed], [true, false]);
  const c1 = new MiniReview(), r1 = mountImageReview(c1, [{ ...bankWord, imageCandidates: [{ ...riverPhoto, ml: { model: CLIP_TAG, score: 0.4, trainedLabels: 52 } }] }]);
  env.cleanup.push(() => r1.destroy());
  assert.match(c1.innerHTML, /Choose an image/); assert.doesNotMatch(c1.innerHTML, /learning|model|trained|labels|parameters|Settings|confidence|uncertain/i);
  await c1.click('choose'); assert.match(c1.innerHTML, /aria-checked="true"/);

  let finishLoad;
  withGlobals(t, { Worker: class { postMessage(d) { finishLoad = () => { this.onmessage({ data: { type: 'status', phase: 'ready', backend: 'wasm' } }); this.onmessage({ data: { id: d.id, result: { backend: 'wasm' } } }); }; } terminate() {} } });
  const c2 = new MiniReview(), r2 = mountImageReview(c2, [{ ...bankWord, imageCandidates: [riverPhoto] }]);
  env.cleanup.push(() => r2.destroy());
  await c2.click('choose'); const selHtml = c2.innerHTML;
  disableImageLearning(); assert.equal(c2.innerHTML, selHtml);
  const loading = enableImageLearning({ allowMetered: true }); assert.equal(c2.innerHTML, selHtml);
  finishLoad(); await loading;
  assert.deepEqual([getImageLearningStatus().installed, c2.innerHTML], [true, selHtml]);
  r2.destroy(); disableImageLearning(); assert.equal(c2.innerHTML, selHtml);

  const msgs = [], states = [];
  env.cleanup.push(subscribeImageLearning(s => states.push(s)));
  env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  await env.initialize();
  withGlobals(t, { Worker: class { postMessage(d) { msgs.push(d.type); queueMicrotask(() => { if (d.type === 'texts') this.onmessage({ data: { type: 'status', phase: 'ready', backend: 'wasm' } }); this.onmessage({ data: { id: d.id, result: d.type === 'texts' ? d.payload.texts.map((_, i) => basis(i ? 1 : 0)) : basis(0) } }); }); } terminate() {} } });
  const lazy = await rankImagesLocally(bankWord, [riverPhoto], { fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  assert.deepEqual([msgs, lazy[0].ml.model, Number.isFinite(lazy[0].ml.score), getImageLearningStatus().enabled, getImageLearningStatus().installed, states.some(s => s.phase === 'ready' && s.installed)], [['texts', 'image'], CLIP_TAG, true, true, true, true]);

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  let imgCalls = 0;
  withGlobals(t, { Worker: class { postMessage(d) { const res = d.type === 'texts' ? d.payload.texts.map((_, i) => basis(i ? 1 : 0)) : (() => { const i = imgCalls++; return i === 8 ? basis(1) : basis(i + 2).map((v, k) => (k === 0 ? 0.6 : v * 0.8)); })(); queueMicrotask(() => { if (d.type === 'texts') this.onmessage({ data: { type: 'status', phase: 'ready', backend: 'wasm' } }); this.onmessage({ data: { id: d.id, result: res } }); }); } terminate() {} } });
  const cands45 = Array.from({ length: 45 }, (_, i) => ({ url: `https://clip45.test/${i}.jpg`, title: `River scene ${i}`, visualScene: `scene ${i % 3}` }));
  const exRes = await rankImagesLocally(bankWord, cands45, { exhaustiveScoring: true, fetchImpl: async u => imgResp(String(u)), decode: decode64, resize: () => assert.fail('No resize') });
  assert.deepEqual([imgCalls, exRes.length, exRes.some(i => i.url === cands45[8].url)], [9, 8, false]);

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  let fbCalls = 0;
  withGlobals(t, { Worker: class { async postMessage(d) { let res; if (d.type === 'texts') res = d.payload.texts.map((_, i) => basis(i ? 1 : 0)); else { fbCalls++; const idx = Number(new URL(await d.payload.blob.text()).pathname.slice(1, -4)), sim = 0.05 + idx * 0.005; res = Array(CLIP_DIMENSION).fill(0); res[0] = sim; res[1] = 0.2; res[idx + 2] = Math.sqrt(1 - sim ** 2 - 0.04); } queueMicrotask(() => { if (d.type === 'texts') this.onmessage({ data: { type: 'status', phase: 'ready', backend: 'wasm' } }); this.onmessage({ data: { id: d.id, result: res } }); }); } terminate() {} } });
  const fbCands = Array.from({ length: 12 }, (_, i) => ({ url: `https://fallback-review.test/${i}.jpg` }));
  const fbImgs = await rankImagesLocally(bankWord, fbCands, { fetchImpl: async u => imgResp(String(u)), decode: decode64, resize: () => assert.fail('No resize') });
  assert.deepEqual([fbCalls, fbImgs.length, fbImgs.map(i => i.url)], [9, 9, fbCands.slice(0, 9).reverse().map(i => i.url)]);
  assert.ok(fbImgs.every(i => i.ml.belowThreshold && i.ml.selected <= i.ml.unwanted) && fbImgs.every((i, idx) => !idx || i.ml.cosine <= fbImgs[idx - 1].ml.cosine));
  const cFb = new MiniReview(), rFb = mountImageReview(cFb, [{ ...bankWord, imageCandidates: fbImgs }]);
  env.cleanup.push(() => rFb.destroy());
  assert.match(cFb.innerHTML, /No images passed the match threshold/); assert.doesNotMatch(cFb.innerHTML, /aria-checked="true"/);
  await cFb.click('choose'); assert.match(cFb.innerHTML, /aria-checked="true"/);

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  withGlobals(t, { Worker: class { postMessage(d) { queueMicrotask(() => this.onmessage({ data: { id: d.id, error: 'Synthetic inference failure' } })); } terminate() {} } });
  const errImgs = await findRelevantImages(bankWord, { provider: 'pexels', pexelsApiKey: 'synthetic-test-key', aiScenes: false, validateImages: false, limit: 9, onlyExtraQueries: true, extraQueries: ['river bank'], fetchImpl: async () => ({ ok: true, json: async () => ({ photos: Array.from({ length: 20 }, (_, i) => ({ id: 9000 + i, url: `https://www.pexels.com/photo/${9000 + i}/`, alt: `River scene ${i}`, src: { medium: `https://images.pexels.com/photos/${9000 + i}/image.jpeg` } })) }) }) });
  assert.deepEqual([errImgs.length, errImgs.every(i => i.ml.screening === 'not-scored' && i.ml.uncertain && !i.ml.belowThreshold)], [3, true]);
  const cErr = new MiniReview(), rErr = mountImageReview(cErr, [{ ...bankWord, imageCandidates: errImgs }]);
  env.cleanup.push(() => rErr.destroy());
  assert.match(cErr.innerHTML, /have not been checked/); assert.doesNotMatch(cErr.innerHTML, /No images passed the match threshold/);

  for (const mode of ['good', 'scarce', 'duplicates', 'late-scene']) {
    disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
    let calls = 0;
    withGlobals(t, { Worker: class { postMessage(d) { const res = d.type === 'texts' ? d.payload.texts.map((_, i) => basis(i ? 1 : 0)) : (() => { const idx = calls++; return mode === 'scarce' && idx < 44 ? basis(1) : basis(mode === 'duplicates' ? 2 : idx + 2).map((v, i) => (i === 0 ? 0.6 : v * 0.8)); })(); queueMicrotask(() => { if (d.type === 'texts') this.onmessage({ data: { type: 'status', phase: 'ready', backend: 'wasm' } }); this.onmessage({ data: { id: d.id, result: res } }); }); } terminate() {} } });
    const cands = Array.from({ length: 45 }, (_, i) => ({ url: `https://adaptive-${mode}.test/${i}.jpg`, visualScene: mode === 'late-scene' && i === 44 ? 'last' : `scene${mode === 'late-scene' ? 0 : i % 3}` }));
    const res = await rankImagesLocally(bankWord, cands, { fetchImpl: async u => imgResp(String(u)), decode: decode64 });
    assert.equal(calls, mode === 'late-scene' ? 4 : 9, mode);
    assert.ok(res.length >= 1 && res.every(i => i.ml.screening === 'scored'));
    if (mode === 'scarce') assert.ok(res.every(i => i.ml.belowThreshold));
    if (mode === 'late-scene') assert.ok(res.some(i => i.visualScene === 'last'));
  }

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  let progImgs = 0; const progDl = [];
  withGlobals(t, { Worker: class { postMessage(d) { const res = d.type === 'texts' ? d.payload.texts.map((_, i) => basis(i ? 1 : 0)) : d.type === 'image' ? (() => { const idx = progImgs++, sim = idx === 0 ? 0.8 : 0.5; return basis(idx + 2).map((v, i) => (i === 0 ? sim : v * Math.sqrt(1 - sim ** 2))); })() : { backend: 'wasm' }; queueMicrotask(() => this.onmessage({ data: { id: d.id, result: res } })); } terminate() {} } });
  const progSession = createImageScoringSession();
  const progRes = await rankImagesLocally(bankWord, Array.from({ length: 9 }, (_, i) => ({ url: `https://six-first.test/${i}.jpg` })), { imageScoringSession: progSession, imageCandidateBudget: 9, deferImageScoring: true, fetchImpl: async u => { progDl.push(u); return imgResp(u); }, decode: decode64 });
  assert.deepEqual([progImgs, progDl.length, progRes.filter(i => i.ml.screening === 'pending').length], [3, 3, 6]);
  const snaps = [];
  await new Promise(resolve => progSession.subscribe(progRes.at(-1).ml.reviewJob, u => { snaps.push(u); if (!u.some(i => i.ml.screening === 'pending')) resolve(); }));
  assert.deepEqual([snaps.map(u => u.filter(i => i.ml.screening === 'pending').length), progImgs, progDl.length], [[5, 4, 3, 2, 1, 0], 9, 9]);
  progSession.clear(); assert.equal(progSession.size, 0);

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  let scImg = 0, scTxt = 0;
  withGlobals(t, { Worker: class { postMessage(d) { const res = d.type === 'texts' ? (scTxt++, d.payload.texts.map(() => basis(scTxt % 2))) : d.type === 'image' ? (scImg++, basis(0)) : { backend: 'wasm' }; queueMicrotask(() => this.onmessage({ data: { id: d.id, result: res } })); } terminate() {} } });
  const scSess = createImageScoringSession(), scOpts = { imageScoringSession: scSess, fetchImpl: async () => imgResp('same bytes'), decode: decode64 };
  const sc1 = await rankImagesLocally(bankWord, [riverPhoto], scOpts);
  const sc2 = await rankImagesLocally({ ...bankWord, definition: 'A different definition.' }, [riverPhoto], scOpts);
  assert.deepEqual([scImg, scTxt, sc1[0].ml.sense !== sc2[0].ml.sense, sc1[0].ml.selected !== sc2[0].ml.selected], [1, 2, true, true]);
  scSess.clear(); assert.equal(scSess.size, 0);
  await rankImagesLocally(bankWord, [riverPhoto], { ...scOpts, imageScoringSession: createImageScoringSession() });
  assert.equal(scImg, 2);

  disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  const textPrompts = [];
  withGlobals(t, { Worker: class { async postMessage(d) { let res = { backend: 'wasm' }; if (d.type === 'texts') { textPrompts.push(d.payload.texts); res = d.payload.texts.map((_, i) => basis(i === 0 ? 0 : 1)); } if (d.type === 'image') res = basis(new URL(await d.payload.blob.text()).pathname.endsWith('/word/0.jpg') ? 0 : 1); queueMicrotask(() => this.onmessage({ data: { id: d.id, result: res } })); } terminate() {} } });
  for (const budget of [3, 6, 9]) {
    const sess = createImageScoringSession();
    const cands = await findRelevantImages({ ...bankWord, word: `probe${budget}` }, {
      imageCandidateBudget: budget, imageScoringSession: sess, deferImageScoring: true, aiScenes: false, provider: 'pexels', pexelsApiKey: 'synthetic', validateImages: false,
      fetchImpl: async v => { const u = new URL(v); if (u.hostname !== 'api.pexels.com') return imgResp(v); const q = u.searchParams.get('query') === `probe${budget}` ? 'word' : 'definition', n = Number(u.searchParams.get('per_page')); return Response.json({ photos: Array.from({ length: n }, (_, i) => ({ url: `https://full-budget.test/${budget}/${q}/${i}`, alt: 'A photo', src: { medium: `https://full-budget.test/${budget}/${q}/${i}.jpg` } })) }); },
      decode: decode64,
    });
    assert.deepEqual([cands.length, cands.filter(i => i.ml.screening === 'scored').length], [budget, 3]);
    const fin = budget === 3 ? cands : await new Promise(r => sess.subscribe(cands.at(-1).ml.reviewJob, u => { if (!u.some(i => i.ml.screening === 'pending')) r(u); }));
    assert.deepEqual([fin.length, /word\/0\.jpg$/.test(fin[0].url), fin.filter(i => i.ml.belowThreshold).length], [budget, true, budget - 1]);
    sess.clear();
  }
  assert.ok(textPrompts[0].includes('A photo of probe3') && textPrompts[0][0].includes(bankWord.definition));
});

test('multi-worker pools, foreground worker cap, helper failure retry, and non-blocking cold helper', async t => {
  const nav = { hardwareConcurrency: 4, deviceMemory: 8 };
  const env = setupRuntime(t, { navigator: nav, caches: cachedFiles([]) });
  await env.initialize();
  const workers = [], scored = [];
  withGlobals(t, { Worker: class { constructor() { workers.push(this); } postMessage(d) { queueMicrotask(async () => { let res; if (d.type === 'initialize') { if (d.role === 'vision') assert.equal(d.allowDownloads, false); res = { backend: 'wasm' }; } else if (d.type === 'texts') res = d.payload.texts.map((_, i) => basis(i ? 1 : 0)); else { const idx = Number(await d.payload.blob.text()); scored.push(idx); res = basis(idx + 2).map((v, i) => (i === 0 ? 0.6 : v * 0.8)); } this.onmessage({ data: { id: d.id, result: res } }); }); } terminate() {} } });
  for (const size of [3, 4]) {
    nav.hardwareConcurrency = size + 1; assert.equal(inferencePlan().workers, size);
    workers.length = 0; scored.length = 0; await enableImageLearning();
    const cands = Array.from({ length: 45 }, (_, i) => ({ url: `https://pool-${size}.test/${i}.jpg` }));
    const res = await rankImagesLocally(bankWord, cands, { exhaustiveScoring: true, fetchImpl: async u => { const idx = Number(new URL(u).pathname.slice(1, -4)); return new Response(String(idx), { status: idx === 5 ? 404 : 200, headers: { 'content-type': 'image/jpeg' } }); }, decode: decode64 });
    const exp = cands.slice(0, 9).map((_, i) => i).filter(i => i !== 5);
    assert.deepEqual([workers.length, scored.sort((a, b) => a - b), res.map(i => i.url).sort()], [size, exp, exp.map(i => cands[i].url).sort()]);
    disableImageLearning();
  }

  nav.hardwareConcurrency = 8; nav.deviceMemory = 8;
  withGlobals(t, { Worker: class { constructor() { workers.push(this); } postMessage(d) { const res = d.type === 'initialize' ? { backend: 'wasm' } : d.type === 'texts' ? d.payload.texts.map((_, i) => basis(i ? 1 : 0)) : (scored.push(d.payload.blob), basis(0)); queueMicrotask(() => this.onmessage({ data: { id: d.id, result: res } })); } terminate() {} } });
  for (const count of [3, 40]) {
    disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
    workers.length = 0; scored.length = 0; await enableImageLearning();
    let dl = 0;
    await rankImagesLocally(bankWord, Array.from({ length: count }, (_, i) => ({ url: `https://bounded-workers-${count}.test/${i}.jpg` })), { localCandidateLimit: 45, fetchImpl: async u => { dl++; return imgResp(String(u)); }, decode: decode64 });
    assert.deepEqual([workers.length, dl, scored.length], [count === 3 ? 1 : 2, Math.min(count, 9), Math.min(count, 9)]);
  }

  nav.hardwareConcurrency = 4; nav.deviceMemory = 4; disableImageLearning(); env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'accepted' }));
  const okIdx = [], terminated = []; let constructed = 0, helperFails = 0;
  withGlobals(t, { Worker: class { constructor() { this.index = constructed++; } postMessage(d) { queueMicrotask(async () => { if (d.type === 'initialize') this.onmessage({ data: { id: d.id, result: { backend: 'wasm' } } }); else if (d.type === 'texts') this.onmessage({ data: { id: d.id, result: d.payload.texts.map((_, i) => basis(i ? 1 : 0)) } }); else if (d.type === 'image') { const idx = Number(await d.payload.blob.text()); await new Promise(r => setTimeout(r, 1)); if (this.index > 0) { assert.equal(d.allowDownloads, false); helperFails++; this.onmessage({ data: { id: d.id, error: 'Vision helper failed' } }); return; } okIdx.push(idx); this.onmessage({ data: { id: d.id, result: basis(idx + 2).map((v, i) => (i === 0 ? 0.6 : v * 0.8)) } }); } }); } terminate() { terminated.push(this.index); } } });
  const rCands = Array.from({ length: 8 }, (_, i) => ({ url: `https://retry-helper.test/${i}.jpg` }));
  const rRes = await rankImagesLocally(bankWord, rCands, { exhaustiveScoring: true, fetchImpl: async u => imgResp(new URL(u).pathname.slice(1, -4)), decode: decode64 });
  assert.ok(helperFails > 0); assert.deepEqual([terminated, okIdx.sort((a, b) => a - b), rRes.map(i => i.url)], [[1], rCands.map((_, i) => i), rCands.map(i => i.url)]);

  const { rankImagesLocally: rankFresh, disableImageLearning: disableFresh } = await import(`../js/services/imageLearning.js?coldHelper=${Date.now()}`);
  t.after(() => disableFresh());
  const coldW = [], coldScored = [], waiting = [];
  withGlobals(t, { Worker: class { constructor() { this.index = coldW.length; coldW.push(this); } postMessage(d) { if (this.index && d.type === 'initialize') { waiting.push(() => this.onmessage({ data: { id: d.id, result: { backend: 'wasm' } } })); return; } queueMicrotask(async () => { if (d.type === 'cancel') return; if (d.type === 'image') { coldScored.push(this.index); await new Promise(r => setTimeout(r, 1)); } this.onmessage({ data: { id: d.id, result: d.type === 'initialize' ? { backend: 'wasm' } : d.type === 'texts' ? d.payload.texts.map(() => basis(0)) : basis(0) } }); }); } terminate() {} } });
  const coldCands = Array.from({ length: 8 }, (_, i) => ({ url: `https://cold-helper.test/${i}.jpg` }));
  const runCold = () => rankFresh(bankWord, coldCands, { exhaustiveScoring: true, fetchImpl: async u => imgResp(String(u)), decode: decode64 });
  const timer = setTimeout(() => assert.fail('Cold helper blocked'), 1000); t.after(() => clearTimeout(timer));
  await runCold(); clearTimeout(timer);
  assert.deepEqual([coldW.length, waiting.length, coldScored], [2, 1, Array(8).fill(0)]);
  waiting[0](); coldScored.length = 0; await runCold();
  assert.deepEqual([coldScored.includes(1), coldW.length], [true, 2]);
});

test('warmup lifecycle: idle scheduling, deduplication, persistence, disable races, upgrades, and GPU-to-CPU fallback', async t => {
  let env = setupRuntime(t, { fakeTimers: true });
  const f1 = await env.initialize(), f2 = await env.initialize();
  assert.deepEqual([f1.enabled, f2.installed, env.workers.length, env.scheduled.length, getImageLearningStatus().phase], [true, true, 0, 1, 'idle']);
  env.scheduled[0].callback(); await warmImageLearning({ storage: env.storage });
  assert.deepEqual([env.workers.length, env.workers[0].messages.map(m => m.type), env.workers[0].messages[0].allowDownloads, getImageLearningStatus().phase], [1, ['initialize'], false, 'ready']);
  assert.equal(env.timers.size, 0); env.tick(125_000); assert.equal(env.workers[0].terminated, false);
  const scored = await rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  assert.deepEqual([scored[0].ml.model, Number.isFinite(scored[0].ml.score), env.workers[0].messages.map(m => m.type), env.workers.length, env.timers.size, env.delays.includes(120_000)], [CLIP_TAG, true, ['initialize', 'texts', 'image'], 1, 0, false]);
  env.tick(125_000); await enableImageLearning({ storage: env.storage, download: false });
  assert.deepEqual([env.workers.length, env.workers[0].terminated], [1, false]);

  env = setupRuntime(t, { config: { enabled: true }, autoInit: false, fakeTimers: true });
  await env.initialize();
  const wA = warmImageLearning({ storage: env.storage }), wB = warmImageLearning({ storage: env.storage });
  assert.deepEqual([wA === wB, env.scheduled[0].cancelled, env.workers.length, env.workers[0].messages.length], [true, true, 1, 1]);
  env.workers[0].answer(); await wA; await warmImageLearning({ storage: env.storage });
  assert.equal(env.workers[0].messages.length, 1);

  env = setupRuntime(t, { config: { enabled: false }, fakeTimers: true });
  assert.deepEqual([(await env.initialize()).enabled, env.scheduled.length], [false, 0]);
  env.storage.setItem(CONFIG_KEY, JSON.stringify({ enabled: true, downloadConsent: 'not-requested' }));
  await env.initialize({ cacheStorage: cachedFiles([]) }); assert.equal(env.scheduled.length, 0);
  env.storage.setItem(CONFIG_KEY, '{}'); let prompts = 0;
  await env.initialize({ cacheStorage: cachedFiles([]), requestDownload: async () => { prompts++; return false; } });
  assert.deepEqual([prompts, env.scheduled.length, env.workers.length], [1, 0, 0]);

  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  await env.initialize(); disableImageLearning();
  assert.equal(env.scheduled[0].cancelled, true); env.scheduled[0].callback();
  assert.deepEqual([env.workers.length, getImageLearningStatus().phase], [0, 'off']);

  env = setupRuntime(t, { config: { enabled: true }, autoInit: false, fakeTimers: true });
  await env.initialize();
  const wp = warmImageLearning({ storage: env.storage }), rp = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage });
  const rej = assert.rejects(wp, /stopped/), oldW = env.workers[0];
  disableImageLearning(); await rej;
  assert.deepEqual([await rp, oldW.terminated], [[], true]);
  oldW.status({ phase: 'ready', backend: 'webgpu', message: 'Late' }); oldW.answer();
  assert.deepEqual([getImageLearningStatus().phase, getImageLearningStatus().enabled, env.timers.size], ['off', false, 0]);

  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  await env.initialize();
  const fg = await rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  assert.equal(env.scheduled[0].cancelled, true); env.scheduled[0].callback(); await warmImageLearning({ storage: env.storage });
  assert.deepEqual([env.workers.length, env.workers[0].messages.map(m => m.type), fg[0].ml.model], [1, ['texts', 'image'], CLIP_TAG]);

  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  const rpc = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage });
  disableImageLearning();
  assert.deepEqual([await rpc, getImageLearningStatus().phase, getImageLearningStatus().enabled, env.workers.length, env.workers[0].terminated], [[], 'off', false, 1, true]);

  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  let relDec, startDec; const decP = new Promise(r => { startDec = r; });
  const decRank = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: () => { startDec(); return new Promise(r => { relDec = () => r({ width: 64, height: 64 }); }); }, resize: () => assert.fail('No resize') });
  await decP; disableImageLearning(); relDec();
  assert.deepEqual([await decRank, env.workers.length, env.workers[0].messages.map(m => m.type), env.workers[0].terminated, getImageLearningStatus().phase], [[], 1, ['texts'], true, 'off']);

  const origModel = driveSync.imageHistory.model;
  t.after(() => { driveSync.imageHistory.model = origModel; });
  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  let relMod, startMod; const modP = new Promise(r => { startMod = r; });
  driveSync.imageHistory.model = () => { startMod(); return new Promise(r => { relMod = r; }); };
  const modRank = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  await modP; disableImageLearning(); relMod(null);
  assert.deepEqual([await modRank, getImageLearningStatus().phase], [[], 'off']);

  env = setupRuntime(t, { config: { enabled: true }, autoInit: false, fakeTimers: true });
  let relOld, startOld, modCalls = 0; const oldModP = new Promise(r => { startOld = r; });
  driveSync.imageHistory.model = () => (++modCalls === 1 ? new Promise(r => { relOld = r; startOld(); }) : Promise.resolve(null));
  const oldWrm = warmImageLearning({ storage: env.storage });
  env.workers[0].answer(undefined, { result: { backend: 'old-backend' } }); await oldModP;
  env.workers[0].onerror();
  const repWrm = warmImageLearning({ storage: env.storage });
  env.workers[1].answer(undefined, { result: { backend: 'new-backend' } }); await repWrm;
  assert.equal(getImageLearningStatus().backend, 'new-backend');
  relOld(null); await oldWrm;
  assert.deepEqual([getImageLearningStatus().phase, getImageLearningStatus().backend], ['ready', 'new-backend']);
  driveSync.imageHistory.model = origModel;

  env = setupRuntime(t, { config: { enabled: true }, autoInit: false, fakeTimers: true });
  const rStart = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  let settled = false; const wWait = warmImageLearning({ storage: env.storage }).then(r => { settled = true; return r; });
  await new Promise(r => queueMicrotask(r)); assert.equal(settled, false);
  const initMsg = env.workers[0].messages.find(m => m.type === 'initialize'); assert.ok(initMsg);
  env.workers[0].answer(initMsg); assert.equal((await wWait).phase, 'ready'); await rStart; assert.equal(env.workers.length, 1);

  env = setupRuntime(t, { config: { enabled: true }, autoInit: false, fakeTimers: true });
  const wAbort = warmImageLearning({ storage: env.storage }), ac = new AbortController();
  const rAbort = rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, signal: ac.signal, fetchImpl: () => assert.fail('No download') });
  ac.abort(); env.workers[0].answer(); await wAbort;
  assert.deepEqual([await rAbort, env.workers[0].messages.map(m => m.type), env.workers[0].terminated, getImageLearningStatus().phase], [[], ['initialize'], false, 'ready']);

  env = setupRuntime(t, { config: { enabled: true }, fakeTimers: true });
  const pool50 = Array.from({ length: 50 }, (_, i) => ({ ...foxPhoto, url: `https://images.example/pool-${i}.jpg` }));
  const p50 = await rankImagesLocally(runWord, pool50, { storage: env.storage, imageCandidateBudget: 9, fetchImpl: async u => imgResp(String(u)), decode: decode64, resize: () => assert.fail('No resize') });
  assert.equal(env.workers[0].messages.filter(m => m.type === 'image').length, 9);
  assert.ok(p50.length > 0 && p50.every(i => i.ml?.model === CLIP_TAG && Number(/pool-(\d+)/.exec(i.url)[1]) < 9));

  env = setupRuntime(t, { fakeTimers: true });
  const upg = await env.initialize({ cacheStorage: cachedFiles(CLIP_DOWNLOAD_URLS.filter(u => !u.endsWith('/text_model_q4f16.onnx'))) });
  assert.deepEqual([upg.installed, upg.prompted, env.workers.length, env.scheduled.length], [false, false, 0, 1]);
  env.scheduled[0].callback(); await warmImageLearning({ storage: env.storage });
  assert.deepEqual([env.workers.length, env.workers[0].messages[0].allowDownloads, getImageLearningStatus().phase], [1, true, 'ready']);
  await warmImageLearning({ storage: env.storage }); assert.equal(env.workers.length, 1);

  env = setupRuntime(t, { fakeTimers: true });
  for (const nav of [{ onLine: false }, { connection: { saveData: true } }, { connection: { type: 'cellular' } }]) {
    t.mock.getter(globalThis, 'navigator', () => nav);
    await env.initialize({ cacheStorage: cachedFiles([]) }); assert.equal(env.scheduled.length, 0);
  }
  t.mock.getter(globalThis, 'navigator', () => ({ onLine: true }));
  await env.initialize({ cacheStorage: cachedFiles([]) }); assert.equal(env.scheduled.length, 1);
  t.mock.getter(globalThis, 'navigator', () => ({ connection: { saveData: true } }));
  env.scheduled[0].callback(); assert.equal(env.workers.length, 0);

  // Isolated fresh module instance for GPU -> CPU fallback so session fallback memory stays isolated.
  const gpuMod = await import(`../js/services/imageLearning.js?gpuFallback=${Date.now()}`);
  t.after(() => gpuMod.disableImageLearning());
  env = setupRuntime(t, { autoInit: false, fakeTimers: true });
  await gpuMod.initializeImageLearning({ storage: env.storage, cacheStorage: cachedFiles(), scheduleWarmup: env.scheduleWarmup });
  const gw = gpuMod.warmImageLearning({ storage: env.storage });
  const gr = gpuMod.rankImagesLocally(runWord, [foxPhoto], { storage: env.storage, fetchImpl: async () => imgResp(), decode: decode64, resize: () => assert.fail('No resize') });
  const gpu = env.workers[0];
  assert.deepEqual([gpu.messages[0].device, gpu.messages.map(m => m.type)], ['auto', ['initialize']]);
  gpu.answer(gpu.messages[0], { error: 'GPU unavailable', backendFailure: true });
  await new Promise(r => queueMicrotask(r));
  assert.deepEqual([gpu.terminated, env.workers.length], [true, 2]);
  const cpu = env.workers[1];
  assert.deepEqual([cpu.messages[0].device, cpu.messages[0].allowDownloads], ['wasm', false]);
  cpu.answer(); await gw;
  const gImgs = await gr;
  assert.deepEqual([gImgs[0].ml.model, Number.isFinite(gImgs[0].ml.score), cpu.messages.map(m => m.type), cpu.messages.every(m => m.device === 'wasm'), env.workers.length, cpu.terminated, gpuMod.getImageLearningStatus().phase, gpuMod.getImageLearningStatus().backend], [CLIP_TAG, true, ['initialize', 'texts', 'image'], true, 2, false, 'ready', 'wasm']);
});

test('meaning text encoding works when image learning is disabled, reports missing/unsupported, and survives aborts/GPU fallback', async t => {
  const initCfg = { enabled: false, prompted: true, downloadConsent: 'declined' };
  let env = setupRuntime(t, { config: initCfg });
  const init = await env.initialize();
  assert.deepEqual([init.installed, init.enabled, env.scheduled.length], [true, false, 0]);
  const pre = await checkMeaningTextEncodingStatus({ storage: env.storage, cacheStorage: cachedFiles() });
  assert.deepEqual([pre.available, pre.status, pre.imageLearningEnabled, pre.model], [true, 'installed', false, CLIP_TAG]);
  const detail = await encodeDefinitionTextsDetailed(['A swift river current.', 'A stream of water.'], { storage: env.storage, cacheStorage: cachedFiles() });
  assert.deepEqual([detail.ok, detail.status, detail.available, detail.ready, detail.model, detail.vectors.length], [true, 'ready', true, true, CLIP_TAG, 2]);
  assert.deepEqual([env.workers.length, env.workers[0].messages[0].type, env.workers[0].messages[0].allowDownloads, JSON.parse(env.storage.getItem(CONFIG_KEY)), getImageLearningStatus().phase, getImageLearningStatus().enabled], [1, 'texts', false, initCfg, 'off', false]);
  assert.equal((await encodeDefinitionTexts(['A third gloss.'], { storage: env.storage, cacheStorage: cachedFiles() })).length, 1);
  assert.equal(env.workers.length, 1);
  assert.deepEqual(await rankImagesLocally({ word: 'flow', definition: 'A stream of water.' }, [riverPhoto], { storage: env.storage, fetchImpl: () => assert.fail('No fetch when disabled') }), [riverPhoto]);
  assert.deepEqual([(await warmImageLearning({ storage: env.storage })).phase, env.workers[0].messages.filter(m => m.type === 'image').length], ['off', 0]);
  await enableImageLearning({ storage: env.storage, download: false });
  assert.deepEqual([env.workers.length, getImageLearningStatus().phase], [1, 'ready']);

  const partial = cachedFiles(CLIP_DOWNLOAD_URLS.filter(u => !u.endsWith('/text_model_q4f16.onnx')));
  env = setupRuntime(t, { config: initCfg, caches: partial });
  await clearImageModelDownloads();
  const missSt = await checkMeaningTextEncodingStatus({ storage: env.storage, cacheStorage: partial });
  assert.deepEqual([missSt.available, missSt.installed, missSt.status], [false, false, 'not-installed']); assert.match(missSt.message, /not installed/i);
  const missDet = await encodeDefinitionTextsDetailed(['Some definition.'], { storage: env.storage, cacheStorage: partial });
  assert.deepEqual([missDet.ok, missDet.status, missDet.vectors, await encodeDefinitionTexts(['Some definition.'], { storage: env.storage, cacheStorage: partial }), env.workers.length, getImageLearningStatus().meaningTextEncoding.status], [false, 'not-installed', null, null, 0, 'not-installed']);

  const txtMod = await import(`../js/services/imageLearning.js?textGpu=${Date.now()}`);
  t.after(() => txtMod.disableImageLearning());
  env = setupRuntime(t, { autoInit: false });
  await txtMod.initializeImageLearning({ storage: env.storage, cacheStorage: cachedFiles(), scheduleWarmup: env.scheduleWarmup });
  const wm = txtMod.warmImageLearning({ storage: env.storage }), ac = new AbortController();
  const ab = txtMod.encodeDefinitionTexts(['First sense.'], { storage: env.storage, cacheStorage: cachedFiles(), signal: ac.signal });
  ac.abort(new Error('Caller timed out')); await assert.rejects(ab, /Caller timed out/);
  assert.deepEqual([env.workers.length, env.workers[0].terminated], [1, false]);
  const waitCall = txtMod.encodeDefinitionTextsDetailed(['Second sense.'], { storage: env.storage, cacheStorage: cachedFiles() });
  env.workers[0].answer(env.workers[0].messages[0], { error: 'GPU unavailable', backendFailure: true });
  await new Promise(r => queueMicrotask(r));
  assert.deepEqual([env.workers[0].terminated, env.workers.length, env.workers[1].messages[0].device, env.workers[1].messages[0].allowDownloads], [true, 2, 'wasm', false]);
  env.workers[1].answer(env.workers[1].messages[0]); await wm;
  const waitRes = await waitCall;
  assert.deepEqual([waitRes.ok, waitRes.vectors.length, env.workers.length, env.workers[1].messages.map(m => m.type), env.workers[1].messages[1].allowDownloads], [true, 1, 2, ['initialize', 'texts'], false]);

  env = setupRuntime(t, { config: { enabled: false } });
  withGlobals(t, { Worker: undefined });
  const unsupSt = await checkMeaningTextEncodingStatus({ storage: env.storage, cacheStorage: cachedFiles() });
  const unsupDet = await encodeDefinitionTextsDetailed(['Sense text.'], { storage: env.storage, cacheStorage: cachedFiles() });
  assert.deepEqual([unsupSt.available, unsupSt.status, unsupDet.ok, unsupDet.status, unsupDet.vectors], [false, 'unsupported', false, 'unsupported', null]);
});

test('setup consent flow, download verification, clip-worker runtime/tower cleanup, and worker batching/text cache', async t => {
  const st1 = new MemoryStorage(); let prompts = 0, installs = 0;
  const opts1 = { storage: st1, cacheStorage: cachedFiles([]), requestDownload: async () => { prompts++; return false; }, enable: async () => { installs++; } };
  assert.deepEqual([(await initializeImageLearning(opts1)).prompted, (await initializeImageLearning(opts1)).prompted, prompts, installs, imageLearningEnabled(st1), JSON.parse(st1.getItem(CONFIG_KEY)).downloadConsent], [true, false, 1, 0, false, 'declined']);

  const st2 = new MemoryStorage(); let p2 = 0;
  await assert.rejects(initializeImageLearning({ storage: st2, cacheStorage: cachedFiles([]), requestDownload: async () => { p2++; return true; }, enable: async o => { assert.deepEqual([o.allowMetered, JSON.parse(st2.getItem(CONFIG_KEY)).downloadConsent], [true, 'accepted']); throw new Error('offline'); } }), /offline/);
  await initializeImageLearning({ storage: st2, cacheStorage: cachedFiles([]), requestDownload: async () => { p2++; return false; } });
  assert.deepEqual([p2, imageLearningEnabled(st2)], [1, true]);

  const st3 = new MemoryStorage();
  const r3 = await initializeImageLearning({ storage: st3, cacheStorage: cachedFiles(), requestDownload: () => { throw Error('no prompt'); }, enable: () => { throw Error('no dl'); } });
  assert.deepEqual([r3.installed, r3.enabled, JSON.parse(st3.getItem(CONFIG_KEY)).downloadConsent], [true, true, 'not-requested']);

  const empty = cachedFiles(); await (await empty.open(CLIP_CACHE)).put(CLIP_DOWNLOAD_URLS[0], new Response('', { headers: { 'content-length': '0' } }));
  assert.deepEqual([
    await hasDownloadedImageModel(cachedFiles(CLIP_DOWNLOAD_URLS.slice(1))),
    await hasDownloadedImageModel(cachedFiles(CLIP_DOWNLOAD_URLS.filter(u => !u.includes('/ort-wasm-')))),
    await hasDownloadedImageModel(cachedFiles(CLIP_DOWNLOAD_URLS.map(u => u.replaceAll(CLIP_MODEL_BASE, 'https://example.test/retired/')))),
    await hasDownloadedImageModel(empty),
    await hasDownloadedImageModel(cachedFiles()),
  ], [false, true, false, false, true]);

  const inspected = [], nonRt = CLIP_DOWNLOAD_URLS.filter(u => !u.includes('/ort-wasm-'));
  assert.equal(await hasDownloadedImageModel({ keys: async () => [CLIP_CACHE], open: async () => ({ has: async u => { inspected.push(u); return u !== nonRt[0]; } }) }), false);
  assert.deepEqual(inspected, nonRt);

  const st4 = new MemoryStorage();
  st4.setItem(CONFIG_KEY, JSON.stringify({ enabled: false }));
  assert.equal((await initializeImageLearning({ storage: st4, cacheStorage: cachedFiles() })).enabled, false);
  st4.setItem(CONFIG_KEY, JSON.stringify({ enabled: true }));
  await initializeImageLearning({ storage: st4, cacheStorage: cachedFiles([]) });
  assert.equal(JSON.parse(st4.getItem(CONFIG_KEY)).downloadConsent, 'accepted');

  const sent = [];
  withGlobals(t, { localStorage: new MemoryStorage(), Worker: class { postMessage(d) { sent.push(d); queueMicrotask(() => this.onmessage({ data: { id: d.id, result: { backend: 'wasm' } } })); } terminate() {} } });
  t.after(() => disableImageLearning());
  await initializeImageLearning({ cacheStorage: cachedFiles([]), requestDownload: async () => false });
  await enableImageLearning({ allowMetered: true });
  assert.deepEqual([sent[0].allowDownloads, imageLearningEnabled()], [true, true]);
  disableImageLearning(); sent.length = 0; globalThis.localStorage = new MemoryStorage();
  await initializeImageLearning({ cacheStorage: cachedFiles() }); disableImageLearning();
  await enableImageLearning({ allowMetered: true, download: false });
  assert.equal(sent[0].allowDownloads, false);

  const calls = [], messages = [];
  const mkWorkerCtx = urls => {
    const env = { fetch: async u => { calls.push(u); return new Response('runtime'); }, backends: { onnx: { wasm: {} } } };
    const fac = { from_pretrained: async (_, o) => { assert.equal(o.local_files_only, false); return {}; } };
    const tow = exp => ({ from_pretrained: async (_, o) => { assert.deepEqual([o.device, o.dtype, o.local_files_only], ['wasm', exp, false]); return {}; } });
    const self = { location: { href: 'https://keepvocab.test/js/ml/clipWorker.bundle.js' }, caches: cachedFiles(urls), postMessage: m => messages.push(m), navigator: { gpu: { requestAdapter: () => { throw Error('No GPU'); } } } };
    const ctx = vm.createContext({ inferenceQueue, createInferenceTimings, env, self, workerModelCache: () => ({}), CLIP_MODEL_BASE, CLIP_MODEL: 'model', CLIP_REVISION: 'revision', CLIP_TAG: 'tag', CLIP_CACHE, VECTOR_DB: 'vectors', CLIP_RUNTIME_URLS, AutoTokenizer: fac, AutoProcessor: fac, SiglipTextModel: tow(CLIP_TEXT_DTYPE), SiglipVisionModel: tow(CLIP_VISION_DTYPE), CLIP_TEXT_DTYPE, CLIP_VISION_DTYPE, URL, Blob, Map, Set, Promise });
    vm.runInContext(WORKER_SRC, ctx);
    return { ctx, self, env };
  };
  const wCached = mkWorkerCtx(CLIP_RUNTIME_URLS);
  await wCached.self.onmessage({ data: { id: 1, type: 'initialize', payload: {}, allowDownloads: false } });
  assert.deepEqual([messages.at(-1).result.backend, vm.runInContext('VECTOR_TAG', wCached.ctx), wCached.env.backends.onnx.wasm.wasmPaths.wasm, calls.length], ['wasm', 'tag:validated-wasm-v1', 'https://keepvocab.test/js/ml/runtime/ort-wasm-simd-threaded.asyncify.wasm', 0]);
  assert.throws(() => wCached.env.fetch('https://example.test/missing-model.onnx'), /missing|Download/);
  const wMiss = mkWorkerCtx([]);
  await wMiss.self.onmessage({ data: { id: 2, type: 'initialize', payload: {}, allowDownloads: false } });
  assert.deepEqual([messages.at(-1).result.backend, calls.length], ['wasm', 0]);

  for (const failing of ['text', 'vision']) {
    const gates = {}, tCalls = {}, disposed = [], tMsgs = [];
    const tow = name => ({ from_pretrained: async () => (++tCalls[name] || (tCalls[name] = 1)) > 1 ? { dispose: async () => disposed.push(`retry-${name}`) } : new Promise((resolve, reject) => { gates[name] = { resolve, reject }; }) });
    const self = { location: { href: 'https://keepvocab.test/js/ml/clipWorker.bundle.js' }, caches: cachedFiles(CLIP_RUNTIME_URLS), postMessage: m => tMsgs.push(m), navigator: {} };
    vm.runInContext(WORKER_SRC, vm.createContext({ inferenceQueue, createInferenceTimings, env: { fetch: async () => { throw Error('No dl'); }, backends: { onnx: { wasm: {} } } }, self, workerModelCache: () => ({}), CLIP_MODEL_BASE, CLIP_MODEL: 'model', CLIP_REVISION: 'revision', CLIP_TAG: 'tag', CLIP_CACHE, VECTOR_DB: 'vectors', CLIP_RUNTIME_URLS, AutoTokenizer: { from_pretrained: async () => ({}) }, AutoProcessor: { from_pretrained: async () => ({}) }, SiglipTextModel: tow('text'), SiglipVisionModel: tow('vision'), CLIP_TEXT_DTYPE, CLIP_VISION_DTYPE, URL, Blob, Map, Set, Promise }));
    const first = self.onmessage({ data: { id: 1, type: 'initialize', payload: {}, allowDownloads: false } });
    for (let i = 0; i < 20 && (!gates.text || !gates.vision); i++) await new Promise(setImmediate);
    assert.ok(gates.text && gates.vision);
    gates[failing].reject(Error(`${failing} unavailable`)); await new Promise(setImmediate);
    assert.equal(tMsgs.some(m => m.id === 1), false);
    const surv = failing === 'text' ? 'vision' : 'text';
    gates[surv].resolve({ dispose: async () => disposed.push(surv) }); await first;
    assert.deepEqual([disposed, tMsgs.at(-1).error], [[surv], `${failing} unavailable`]);
    await self.onmessage({ data: { id: 2, type: 'initialize', payload: {}, allowDownloads: false } });
    assert.deepEqual([tMsgs.at(-1).result.backend, tCalls, disposed], ['wasm', { text: 2, vision: 2 }, [surv]]);
  }

  const mkBatch = () => {
    const bCalls = { texts: [], images: [] };
    const tensor = axes => ({ data: Float32Array.from(axes.flatMap(a => Array.from({ length: 768 }, (_, i) => Number(i === a)))), type: 'float32', dispose() {} });
    const model = { tokenizer: texts => { bCalls.texts.push(texts); return { input_ids: { texts, dispose() {} } }; }, textModel: async ({ input_ids }) => ({ pooler_output: tensor(input_ids.texts.map(s => s.length % 20)) }), processor: async frames => ({ pixel_values: { frames, dispose() {} } }), visionModel: async ({ pixel_values }) => { bCalls.images.push(pixel_values.frames); return { pooler_output: tensor(pixel_values.frames.map(f => f.axis)) }; } };
    const ctx = vm.createContext({ inferenceQueue, createInferenceTimings, ...clipConfig, workerModelCache: () => ({}), IMAGE_PREPROCESSING, normalizedVector, env: { fetch: () => {}, backends: { onnx: { wasm: {} } } }, self: { postMessage() {} }, Blob, crypto, URL, Map, Set, Promise, Float32Array, RawImage: { fromBlob: async () => ({ width: 64, height: 64 }) }, fullFrameImage: async () => ({ axis: 1 }), centerCropImage: async () => ({ axis: 2 }) });
    vm.runInContext(WORKER_SRC, ctx); ctx.fixtureModel = model; vm.runInContext('models = Promise.resolve(fixtureModel)', ctx);
    return { ctx, bCalls };
  };
  const b1 = mkBatch();
  b1.ctx.payload = { texts: ['first', 'second', 'first'] }; const ta = await vm.runInContext("run({ type: 'texts', payload })", b1.ctx);
  assert.deepEqual([b1.bCalls.texts.length, b1.bCalls.texts[0].length, [...ta[0]]], [1, 2, [...ta[2]]]);
  b1.ctx.payload = { texts: ['second', 'new', 'first'] }; const tb = await vm.runInContext("run({ type: 'texts', payload })", b1.ctx);
  assert.deepEqual([b1.bCalls.texts.length, [...b1.bCalls.texts[1]], [...tb[0]], [...tb[2]]], [2, ['new'], [...ta[1]], [...ta[0]]]);

  const b2 = mkBatch();
  b2.ctx.payload = { blob: new Blob(['first'], { type: 'image/jpeg' }), multiView: false }; await vm.runInContext("run({ type: 'image', payload })", b2.ctx);
  b2.ctx.payload.multiView = true; const part = await vm.runInContext("run({ type: 'image', payload })", b2.ctx);
  b2.ctx.payload = { blob: new Blob(['second'], { type: 'image/jpeg' }), multiView: true }; const full = await vm.runInContext("run({ type: 'image', payload })", b2.ctx);
  await vm.runInContext("run({ type: 'image', payload })", b2.ctx);
  assert.deepEqual([b2.bCalls.images.map(x => x.length), [...full.vector], vm.runInContext('memory.size', b2.ctx)], [[1, 2, 2, 2], [...part.vector], 0]);

  const b3 = mkBatch(), vec1 = Array.from({ length: 768 }, (_, i) => Number(i === 1));
  b3.ctx.disk = { transaction: () => ({ objectStore: () => ({ get() { const r = { result: { vector: vec1 } }; queueMicrotask(() => r.onsuccess()); return r; } }) }) };
  vm.runInContext('database = Promise.resolve(disk); self.indexedDB = {}', b3.ctx);
  for (let i = 0; i < 90; i++) await vm.runInContext(`readVector('cached-${i}')`, b3.ctx);
  assert.equal(vm.runInContext('memory.size', b3.ctx), 80);
  b3.ctx.disk.transaction = () => { throw new Error('Database is closed'); };
  b3.ctx.payload = { texts: ['uncached'] }; await vm.runInContext("run({ type: 'texts', payload })", b3.ctx);
  assert.deepEqual([...b3.bCalls.texts[0]], ['uncached']);
});

test('startup scheduler defers across frames, visibility, postTask, fallbacks, errors, and busy queues', async () => {
  const fakeHost = ({ hidden = false, idle = true, scheduler = false, frames = true } = {}) => {
    let id = 0; const listeners = new Set(), fCbs = new Map(), iCbs = new Map(), tCbs = new Map(), tasks = [], calls = [];
    const host = {
      document: { hidden, addEventListener(n, cb) { assert.equal(n, 'visibilitychange'); listeners.add(cb); }, removeEventListener(n, cb) { assert.equal(n, 'visibilitychange'); listeners.delete(cb); } },
      setTimeout(cb, d) { calls.push(['timer', d]); tCbs.set(++id, cb); return id; }, clearTimeout(k) { tCbs.delete(k); }, AbortController,
    };
    if (frames) { host.requestAnimationFrame = cb => { calls.push(['frame']); fCbs.set(++id, cb); return id; }; host.cancelAnimationFrame = k => fCbs.delete(k); }
    if (idle) { host.requestIdleCallback = (...a) => { calls.push(['idle', a.length]); iCbs.set(++id, a[0]); return id; }; host.cancelIdleCallback = k => iCbs.delete(k); }
    if (scheduler) host.scheduler = { postTask(cb, o) { calls.push(['task', o.priority]); return new Promise((resolve, reject) => { tasks.push({ cb, o, resolve, reject }); o.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }); } };
    const flush = m => { const b = [...m.values()]; m.clear(); for (const cb of b) cb(); };
    return { host, calls, fCbs, iCbs, tCbs, tasks, listeners, frame: () => flush(fCbs), idle: () => flush(iCbs), tick: () => flush(tCbs), task() { const r = tasks.shift(); if (r && !r.o.signal.aborted) r.resolve(r.cb()); }, visible(v) { host.document.hidden = !v; for (const cb of [...listeners]) cb(); } };
  };
  const micro = () => new Promise(r => queueMicrotask(r));

  let h = fakeHost({ scheduler: true }), runs = 0;
  scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  assert.deepEqual([runs, h.calls], [0, [['frame']]]);
  h.frame(); assert.deepEqual([runs, h.iCbs.size], [0, 0]);
  h.frame(); assert.deepEqual([runs, h.calls], [0, [['frame'], ['frame'], ['timer', 750], ['idle', 2]]]);
  h.idle(); assert.deepEqual([runs, h.listeners.size], [1, 0]);
  h.visible(true); h.frame(); h.idle(); assert.equal(runs, 1);

  h = fakeHost({ hidden: true }); runs = 0; scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  assert.deepEqual([h.calls, h.listeners.size], [[], 1]);
  h.visible(true); h.frame(); h.frame(); assert.equal(h.iCbs.size, 1);
  h.visible(false); assert.equal(h.iCbs.size, 0); h.idle(); assert.equal(runs, 0);
  h.visible(true); h.frame(); h.frame(); h.idle(); assert.equal(runs, 1);

  for (const phase of [0, 1, 2]) {
    h = fakeHost(); runs = 0; const cancel = scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
    for (let i = 0; i < phase; i++) h.frame();
    cancel(); cancel(); h.frame(); h.frame(); h.idle(); h.visible(true);
    assert.deepEqual([runs, h.fCbs.size, h.iCbs.size, h.listeners.size], [0, 0, 0, 0]);
  }

  h = fakeHost({ idle: false, scheduler: true }); runs = 0;
  const cTask = scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  h.frame(); h.frame(); assert.equal(h.tasks[0].o.priority, 'background');
  const firstTask = h.tasks[0]; h.visible(false); assert.equal(firstTask.o.signal.aborted, true);
  await micro(); h.task(); assert.equal(runs, 0);
  h.visible(true); h.frame(); h.frame(); h.task(); await micro();
  assert.deepEqual([runs, h.listeners.size], [1, 0]); cTask();

  h = fakeHost({ idle: false, scheduler: true }); runs = 0;
  const c2 = scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  h.frame(); h.frame(); const pend = h.tasks[0]; c2(); assert.equal(pend.o.signal.aborted, true); h.task(); await micro(); assert.equal(runs, 0);
  const fb = fakeHost({ idle: false }), cTimer = scheduleImageModelWarmup(() => { runs++; }, { host: fb.host });
  fb.frame(); fb.frame(); assert.deepEqual(fb.calls.at(-1), ['timer', 750]); cTimer(); fb.tick(); assert.deepEqual([runs, fb.listeners.size], [0, 0]);

  h = fakeHost({ idle: false, frames: false }); runs = 0; scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  assert.deepEqual([h.calls, runs], [[['timer', 750]], 0]); h.tick(); assert.deepEqual([runs, h.listeners.size], [1, 0]);

  for (const cb of [() => { throw new Error('failed'); }, () => Promise.reject(new Error('failed'))]) {
    h = fakeHost({ frames: false }); scheduleImageModelWarmup(cb, { host: h.host });
    assert.doesNotThrow(() => h.idle()); await micro(); assert.equal(h.listeners.size, 0);
  }
  h = fakeHost(); delete h.host.document;
  assert.doesNotThrow(() => scheduleImageModelWarmup(() => assert.fail('must not run'), { host: h.host })()); assert.deepEqual(h.calls, []);

  h = fakeHost({ idle: false, scheduler: true, frames: false }); runs = 0; scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
  h.tasks.shift().reject(new Error('scheduler unavailable')); await micro();
  assert.equal(h.tCbs.size, 1); h.tick(); assert.equal(runs, 1);

  for (const scheduler of [false, true]) {
    h = fakeHost({ idle: !scheduler, scheduler }); runs = 0; scheduleImageModelWarmup(() => { runs++; }, { host: h.host });
    h.frame(); h.frame(); assert.equal(h.tCbs.size, 1); h.tick(); h.idle(); h.task(); await micro();
    assert.deepEqual([runs, h.tCbs.size, h.iCbs.size, h.listeners.size], [1, 0, 0, 0]);
  }
});
