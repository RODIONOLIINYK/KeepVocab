import { sha256Hex } from './modelStorage.js';

export const IMAGE_THUMBNAIL_BATCH_LIMIT = 4;
const MAX_DIM = 384, MAX_SRC = 2_000_000, MAX_THUMB = 128_000, MAX_PX = 24_000_000, CACHE_LIMIT = 32, CACHE_BYTES = 2_000_000;
let sharedCache, nextFnId = 0; const fnIds = new WeakMap();

export const createImageThumbnailCache = () => ({
  cache: new Map(), inFlight: new Map(), cachedBytes: 0,
  clear() { for (const p of this.inFlight.values()) p.controller.abort(); this.inFlight.clear(); this.cache.clear(); this.cachedBytes = 0; }
});
const bounded = (v, fb, max) => (v == null || !Number.isFinite(Number(v)) ? fb : Math.max(0, Math.min(max, Math.floor(Number(v)))));
const mimeType = v => { const t = String(v || '').split(';')[0].trim().toLowerCase(); return ['image/jpeg', 'image/png', 'image/webp'].includes(t) ? t : ''; };
const abortError = () => Object.assign(new Error('Image thumbnail preparation was cancelled.'), { name: 'AbortError' });
const abortable = (p, sig) => sig.aborted ? Promise.reject(abortError()) : new Promise((res, rej) => { const a = () => rej(abortError()); sig.addEventListener('abort', a, { once: true }); Promise.resolve(p).then(res, rej).finally(() => sig.removeEventListener('abort', a)); });
const fnId = fn => fnIds.get(fn) ?? (fnIds.set(fn, ++nextFnId), nextFnId);
const forget = (st, k) => { const e = st.cache.get(k); if (e) st.cachedBytes -= e.cost; st.cache.delete(k); };
const imageUrls = (img, orig = false) => {
  const urls = [];
  for (const v of orig ? [img?.url, img?.thumbnailUrl] : [img?.thumbnailUrl, img?.url]) { try { const u = new URL(v); if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !urls.includes(u.href)) urls.push(u.href); } catch {} }
  return urls;
};
async function decodeInBrowser(blob, { signal }) {
  if (typeof globalThis.createImageBitmap === 'function') return globalThis.createImageBitmap(blob);
  if (!globalThis.document?.createElement || !globalThis.URL?.createObjectURL) throw new Error('Image decoding is unavailable.');
  const img = document.createElement('img'), url = URL.createObjectURL(blob);
  try {
    await new Promise((res, rej) => {
      const abort = () => { img.src = ''; rej(abortError()); }, done = cb => () => { signal.removeEventListener('abort', abort); cb(); };
      img.onload = done(res); img.onerror = done(() => rej(new Error('The image could not be decoded.')));
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) return abort(); img.src = url;
    });
    return { width: img.naturalWidth, height: img.naturalHeight, source: img, close: () => { img.src = ''; } };
  } finally { img.onload = img.onerror = null; URL.revokeObjectURL(url); }
}
async function resizeInBrowser(image, { width, height, quality }) {
  const c = typeof globalThis.OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height) : globalThis.document?.createElement('canvas');
  const ctx = c && ((c.width = width), (c.height = height), c.getContext('2d', { alpha: false }));
  if (!ctx) throw new Error('Image resizing is unavailable.');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height); ctx.drawImage(image.source || image, 0, 0, width, height);
  return typeof c.convertToBlob === 'function' ? c.convertToBlob({ type: 'image/jpeg', quality })
    : new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Image encoding failed.')), 'image/jpeg', quality));
}
async function decodeChecked(blob, cfg, sig) {
  const p = Promise.resolve().then(() => cfg.decode(blob, { signal: sig })); p.then(i => { if (sig.aborted) i?.close?.(); }, () => {});
  const img = await abortable(p, sig), { width: w, height: h } = img || {};
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > 16_384 || h > 16_384 || w * h > MAX_PX) { img?.close?.(); throw new Error('Invalid image dimensions.'); }
  return img;
}
async function download(url, cfg, sig) {
  const res = await abortable(cfg.fetchImpl.call(globalThis, url, { signal: sig, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: 'image/jpeg,image/png,image/webp' } }), sig);
  const type = mimeType(res.headers?.get?.('content-type')), len = Number(res.headers?.get?.('content-length'));
  if (!res.ok || !type || len > cfg.maxSourceBytes) { await res.body?.cancel?.().catch(() => {}); throw new Error('Unsupported or oversized image response.'); }
  if (!res.body?.getReader) { const b = await abortable(res.blob(), sig); if (!b.size || b.size > cfg.maxSourceBytes) throw new Error('Oversized image response.'); return new Blob([b], { type }); }
  const reader = res.body.getReader(), chunks = [], cancel = () => { reader.cancel().catch(() => {}); }; let size = 0;
  sig.addEventListener('abort', cancel, { once: true });
  try {
    while (true) { const { done, value } = await abortable(reader.read(), sig); if (done) break; if ((size += value.byteLength) > cfg.maxSourceBytes) throw new Error('Oversized image response.'); chunks.push(value); }
    if (!size) throw new Error('Empty image response.');
    return new Blob(chunks, { type });
  } finally { sig.removeEventListener('abort', cancel); cancel(); reader.releaseLock(); }
}
async function prepare(url, cfg, sig) {
  const src = await download(url, cfg, sig), dec = await decodeChecked(src, cfg, sig);
  try {
    const scale = Math.min(1, cfg.maxDimension / Math.max(dec.width, dec.height)), width = Math.max(1, Math.round(dec.width * scale)), height = Math.max(1, Math.round(dec.height * scale));
    let blob = src;
    if (scale < 1 || src.size > cfg.maxBytes) {
      blob = await abortable(cfg.resize(dec, { width, height, quality: 0.76, signal: sig }), sig);
      if (!mimeType(blob?.type) || !blob.size || blob.size > cfg.maxBytes) return null;
      const resized = await decodeChecked(blob, cfg, sig);
      try { if (resized.width !== width || resized.height !== height) return null; } finally { resized.close?.(); }
    }
    return sig.aborted || !blob.size || blob.size > cfg.maxBytes ? null : { blob, width, height, byteLength: blob.size };
  } finally { dec.close?.(); }
}
async function sharedThumbnail(url, cfg, sig) {
  const st = cfg.thumbnailCache, { cache, inFlight } = st; sig.throwIfAborted();
  const key = JSON.stringify([url, cfg.maxDimension, cfg.maxBytes, cfg.maxSourceBytes, cfg.timeoutMs, fnId(cfg.fetchImpl), fnId(cfg.decode), fnId(cfg.resize)]);
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) { cache.delete(key); cache.set(key, cached); return cached.value; }
  if (cached) forget(st, key);
  let pending = inFlight.get(key);
  if (!pending) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    pending = { controller, users: 0, settled: false };
    pending.promise = prepare(url, cfg, controller.signal).catch(() => null).then(v => {
      if (!controller.signal.aborted) { forget(st, key); const cost = v ? v.byteLength + 128 : 64; cache.set(key, { value: v, cost, expires: Date.now() + (v ? 15 * 60_000 : 30_000) }); st.cachedBytes += cost; while (cache.size > CACHE_LIMIT || st.cachedBytes > CACHE_BYTES) forget(st, cache.keys().next().value); }
      return v;
    }).finally(() => { clearTimeout(timer); pending.settled = true; if (inFlight.get(key) === pending) inFlight.delete(key); });
    inFlight.set(key, pending);
  }
  pending.users += 1;
  try { return await abortable(pending.promise, sig); }
  finally { if (--pending.users === 0 && !pending.settled) { pending.controller.abort(); if (inFlight.get(key) === pending) inFlight.delete(key); } }
}
export async function prepareImageThumbnails(images, options = {}) {
  const limit = bounded(options.limit, IMAGE_THUMBNAIL_BATCH_LIMIT, IMAGE_THUMBNAIL_BATCH_LIMIT);
  const cfg = { thumbnailCache: options.thumbnailCache ?? (sharedCache ||= createImageThumbnailCache()), fetchImpl: options.fetchImpl || globalThis.fetch, decode: options.decode || decodeInBrowser, resize: options.resize || resizeInBrowser,
    maxDimension: bounded(options.maxDimension, MAX_DIM, MAX_DIM), maxSourceBytes: bounded(options.maxSourceBytes, MAX_SRC, MAX_SRC), maxBytes: bounded(options.maxBytes, MAX_THUMB, MAX_THUMB), timeoutMs: Math.max(1, bounded(options.timeoutMs, 5_000, 10_000)) };
  if (!Array.isArray(images) || !limit || !cfg.fetchImpl || !cfg.maxDimension || !cfg.maxBytes || !cfg.maxSourceBytes || options.signal?.aborted) return [];
  const sig = options.signal || new AbortController().signal, results = new Array(Math.min(images.length, limit)); let next = 0;
  await Promise.all(Array.from({ length: Math.min(2, results.length) }, async () => {
    while (next < results.length && !sig.aborted) {
      const i = next++, candidate = images[i];
      for (const url of imageUrls(candidate, options.preferOriginal)) try { const v = await sharedThumbnail(url, cfg, sig); if (v && !sig.aborted) { results[i] = { ...v, candidateId: i, index: i, candidate }; break; } } catch {}
    }
  }));
  return results.filter(Boolean);
}

export function createImageScoringSession() {
  const entries = new Map(), thumbnailCache = createImageThumbnailCache(), jobs = new Map();
  let closed = false, serial = Promise.resolve(), seq = 0;
  const stopJobs = () => { for (const j of jobs.values()) { j.controller.abort(); j.listeners.clear(); } jobs.clear(); };
  return {
    get size() { return entries.size; }, get closed() { return closed; }, thumbnailCache, stopJobs,
    clear() { closed = true; stopJobs(); thumbnailCache.clear(); entries.clear(); },
    defer(run) { if (closed) throw new Error('Image scoring session has ended.'); const key = `image-job-${++seq}`, controller = new AbortController(); jobs.set(key, { controller, listeners: new Set(), run, started: false }); return { key, signal: controller.signal }; },
    subscribe(key, listener) {
      const job = jobs.get(key); if (!job || closed || job.controller.signal.aborted) return () => {};
      job.listeners.add(listener);
      if (!job.started) {
        job.started = true;
        serial = serial.catch(() => {}).then(async () => {
          if (closed || job.controller.signal.aborted) return;
          try { await job.run(v => { if (!closed && !job.controller.signal.aborted) for (const cb of job.listeners) cb(v); }); }
          finally { jobs.delete(key); job.listeners.clear(); }
        }).catch(() => {});
      }
      return () => { job.listeners.delete(listener); if (!job.listeners.size) { job.controller.abort(); jobs.delete(key); } };
    },
    async embed(blob, namespace, compute) {
      if (closed) throw new Error('Image scoring session has ended.');
      const key = `${namespace}:${await sha256Hex(await blob.arrayBuffer())}`;
      if (closed) throw new Error('Image scoring session has ended.');
      let pending = entries.get(key);
      if (!pending) {
        pending = Promise.resolve().then(() => { if (closed) throw new Error('Image scoring session has ended.'); return compute(); }).catch(err => { if (entries.get(key) === pending) entries.delete(key); throw err; });
        entries.set(key, pending); while (entries.size > 96) entries.delete(entries.keys().next().value);
      }
      const res = await pending; if (closed) throw new Error('Image scoring session has ended.'); return res;
    }
  };
}

export function fullFrameGeometry(width, height, size = 256) {
  if (![width, height, size].every(n => Number.isFinite(n) && n > 0)) throw new Error('Invalid image dimensions.');
  const scale = Math.min(1, size / Math.max(width, height)), w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  return { width: w, height: h, left: Math.floor((size - w) / 2), top: Math.floor((size - h) / 2), size };
}
export function centerCropGeometry(width, height, cropFraction = 0.68) {
  if (![width, height, cropFraction].every(n => Number.isFinite(n) && n > 0) || cropFraction > 1) throw new Error('Invalid crop dimensions.');
  const w = Math.max(1, Math.round(width * cropFraction)), h = Math.max(1, Math.round(height * cropFraction));
  return { width: w, height: h, left: Math.floor((width - w) / 2), top: Math.floor((height - h) / 2) };
}
export async function fullFrameImage(image, RawImage, size = 256) {
  const g = fullFrameGeometry(image.width, image.height, size), resized = await image.resize(g.width, g.height), data = new Uint8ClampedArray(size * size * 3).fill(128);
  for (let y = 0; y < resized.height; y++) for (let x = 0; x < resized.width; x++) {
    const src = (y * resized.width + x) * resized.channels, dst = ((y + g.top) * size + x + g.left) * 3;
    const alpha = resized.channels === 4 ? resized.data[src + 3] / 255 : resized.channels === 2 ? resized.data[src + 1] / 255 : 1;
    for (let c = 0; c < 3; c++) data[dst + c] = Math.round(resized.data[src + (resized.channels <= 2 ? 0 : c)] * alpha + 128 * (1 - alpha));
  }
  return new RawImage(data, size, size, 3);
}
export async function centerCropImage(image, RawImage, size = 256, cropFraction = 0.68) {
  const crop = centerCropGeometry(image.width, image.height, cropFraction), ch = image.channels || 3, cropData = new Uint8ClampedArray(crop.width * crop.height * ch);
  for (let y = 0; y < crop.height; y++) cropData.set(image.data.subarray(((crop.top + y) * image.width + crop.left) * ch, ((crop.top + y) * image.width + crop.left + crop.width) * ch), y * crop.width * ch);
  return fullFrameImage(new RawImage(cropData, crop.width, crop.height, ch), RawImage, size);
}
