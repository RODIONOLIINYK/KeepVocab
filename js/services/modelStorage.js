import { bytesToBase64 } from '../utils/base64.js';
import { sharedInferenceScope } from './inferenceRuntime.js';
import { MEANING_CACHE } from '../ml/meaningConfig.js';
import { CLIP_CACHE, CLIP_MODEL_BASE, COMPACT_MODEL_ASSETS, CLIP_RUNTIME_URLS, COMPACT_RUNTIME_ASSET } from '../ml/clipConfig.js';

const urlOf = r => typeof r === 'string' ? r : r?.url;
export async function sha256Hex(input) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', typeof input === 'string' ? new TextEncoder().encode(input) : input)), b => b.toString(16).padStart(2, '0')).join(''); }
export async function hasCachedUrls(cache, urls, { inspectAll = false, rejectEmpty = false, shouldStop = () => false } = {}) {
  if (!cache) return false; let complete = true;
  for (const url of urls) {
    if (shouldStop() || (!inspectAll && !complete)) break;
    if (!(cache.has ? Boolean(await cache.has(url)) : await cache.match(url).then(r => Boolean(r?.ok && (!rejectEmpty || r.headers?.get('content-length') !== '0'))))) complete = false;
  }
  return complete;
}
function nativeStorage() {
  if (globalThis.keepVocabDesktop?.modelStorage) return globalThis.keepVocabDesktop.modelStorage;
  const cap = globalThis.Capacitor; if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.ModelStorage || cap.registerPlugin?.('ModelStorage');
  if (plugin) return args => plugin.operate(args); throw new Error('Native model storage is unavailable.');
}
export function modelCacheStorage() {
  const invoke = nativeStorage(); if (!invoke) return globalThis.caches; const browser = globalThis.caches;
  return {
    keys: async () => [...new Set([...(await invoke({ action: 'caches' })).names, ...(await browser?.keys() || []).filter(n => n.startsWith('keepvocab-clip-model') || n.startsWith('keepvocab-meaning-model'))])],
    delete: async cache => { await invoke({ action: 'drop', cache }); await browser?.delete(cache); return true; },
    open: async cache => {
      const legacy = await browser?.open(cache);
      const native = {
        readLocation: async req => {
          const url = urlOf(req); if (!/^https?:\/\//.test(url || '')) return undefined;
          const key = await sha256Hex(url), stat = () => invoke({ action: 'stat', cache, key }), info = await stat();
          if (info.size > 0) return info; const old = await legacy?.match(req); if (!old?.ok) return undefined;
          await native.put(req, old); await legacy.delete(req); return stat();
        },
        has: async req => Boolean((await native.readLocation(req))?.size),
        match: async req => { const info = await native.readLocation(req); return info?.size ? readModelResponse(info) : undefined; },
        put: async (req, res) => {
          const url = urlOf(req), key = await sha256Hex(url), token = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('');
          const reader = res.body?.getReader(); if (!reader) throw new Error('Empty model file.');
          const buf = new Uint8Array(1024 * 1024); let filled = 0, offset = 0;
          const write = async () => { await invoke({ action: 'write', cache, key, token, offset, data: bytesToBase64(buf.subarray(0, filled)) }); offset += filled; filled = 0; };
          try {
            while (true) { const { value, done } = await reader.read(); if (done) break; for (let s = 0; s < value.byteLength;) { const n = Math.min(buf.length - filled, value.byteLength - s); buf.set(value.subarray(s, s + n), filled); filled += n; s += n; if (filled === buf.length) await write(); } }
            if (filled) await write(); if (!offset) throw new Error('Empty model file.');
            await invoke({ action: 'commit', cache, key, token, size: offset, url, headers: [...res.headers] });
          } catch (err) { void reader.cancel().catch(() => {}); await invoke({ action: 'abort', cache, key, token }).catch(() => {}); throw err; } finally { reader.releaseLock(); }
        },
        delete: async req => { await invoke({ action: 'delete', cache, key: await sha256Hex(urlOf(req)) }); await legacy?.delete(req); return true; },
        keys: async () => [...new Set([...(await invoke({ action: 'keys', cache })).urls, ...(await legacy?.keys() || []).map(urlOf)])]
      };
      return native;
    }
  };
}
export function workerModelCache(cache, { measure = (_s, op) => op() } = {}) {
  const channel = typeof self.postMessage === 'function' ? self : sharedInferenceScope(self, cache === MEANING_CACHE ? 'meaning' : 'clip');
  let next = 0; const pending = new Map();
  channel.addEventListener('message', ({ data }) => { if (data.type !== 'model-cache-result' || data.cache !== cache) return; const it = pending.get(data.cacheId); if (!it) return; pending.delete(data.cacheId); data.error ? it.reject(new Error(data.error)) : it.resolve(data.result); });
  const call = (operation, payload) => new Promise((resolve, reject) => { const cacheId = ++next; pending.set(cacheId, { resolve, reject }); channel.postMessage({ type: 'model-cache', cache, cacheId, operation, ...payload }); });
  return {
    match: async req => { const d = await call('match', { url: urlOf(req) }); return !d ? undefined : d.readUrl ? readModelResponse(d, measure) : new Response(d.bytes, { headers: d.headers }); },
    put: async (req, res) => { await call('put', { url: urlOf(req), bytes: await res.blob(), headers: [...res.headers] }); }
  };
}
export async function handleModelCacheRequest(worker, data) {
  if (data.type !== 'model-cache') return false;
  const reply = { type: 'model-cache-result', cache: data.cache, cacheId: data.cacheId, ...(data.sharedCacheToken !== undefined ? { sharedCacheToken: data.sharedCacheToken } : {}) };
  try {
    if (![CLIP_CACHE, MEANING_CACHE].includes(data.cache)) throw new Error('Unknown model cache.');
    const cache = await modelCacheStorage()?.open(data.cache); if (!cache) throw new Error('Model storage is unavailable.');
    if (data.operation === 'match') { if (cache.readLocation) reply.result = await cache.readLocation(data.url); else { const r = await cache.match(data.url); if (r) reply.result = { bytes: await r.arrayBuffer(), headers: [...r.headers] }; } }
    else if (data.operation === 'put') await cache.put(data.url, new Response(data.bytes, { headers: data.headers }));
    else throw new Error('Unknown model cache operation.');
  } catch (err) { reply.error = err.message; }
  try { worker.postMessage(reply, reply.result?.bytes ? [reply.result.bytes] : []); } catch {}
  return true;
}
export async function readModelResponse(info, measure = (_s, op) => op()) {
  if (typeof info.readUrl !== 'string' || !Number.isSafeInteger(info.size) || info.size <= 0) throw new Error('Invalid stored model location.');
  const finish = measure.start?.('cache-read', { bytes: info.size }), res = await fetch(info.readUrl, { cache: 'no-store' });
  if (!res.ok || !res.body) throw new Error('Stored model could not be read.');
  let count = 0;
  const stream = res.body.pipeThrough(new TransformStream({
    transform(chunk, ctrl) { count += chunk.byteLength; if (count > info.size) { finish?.(); throw new Error('Invalid stored model size.'); } ctrl.enqueue(chunk); },
    flush() { finish?.(); if (count !== info.size) throw new Error('Incomplete stored model.'); }
  }));
  const headers = new Headers(info.headers); headers.set('content-length', String(info.size)); return new Response(stream, { headers });
}
export async function readModelDownload(res, { total = Number(res.headers.get('content-length')) || 0, onProgress = () => {} } = {}) {
  if (!res.body?.getReader) { const bytes = await res.arrayBuffer(); onProgress({ loaded: bytes.byteLength, total: total || bytes.byteLength }); return bytes; }
  const reader = res.body.getReader(), chunks = []; let loaded = 0, last = 0; onProgress({ loaded, total });
  try { while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); loaded += value.byteLength; if (Date.now() - last >= 80) { onProgress({ loaded, total }); last = Date.now(); } } } finally { reader.releaseLock(); }
  onProgress({ loaded, total: total || loaded }); return new Blob(chunks).arrayBuffer();
}
export const renderModelProgress = (id, label) => `<div id="${id}" class="model-download-progress" hidden><progress aria-label="${label}"></progress><span role="status" aria-live="polite"></span></div>`;
export function paintModelProgress(el, state) {
  if (!el) return; const busy = ['downloading', 'loading'].includes(state.phase); el.hidden = !busy; if (!busy) return;
  const progress = el.querySelector('progress'), label = el.querySelector('span'), d = state.downloadProgress;
  if (d?.stage === 'downloading' && d.total > 0) { progress.max = d.total; progress.value = Math.min(d.loaded, d.total); label.textContent = `${Math.floor(100 * progress.value / progress.max)}% · ${(d.loaded / 1e6).toFixed(1)} / ${(d.total / 1e6).toFixed(1)} MB`; }
  else { progress.removeAttribute('value'); label.textContent = d?.stage === 'verifying' ? 'Verifying download…' : 'Preparing model…'; }
}
export async function fetchCompactModelFile(input, options, fetchImpl = globalThis.fetch, onProgress = () => {}) {
  const url = urlOf(input), runtime = url === CLIP_RUNTIME_URLS[1], file = runtime ? 'runtime.wasm' : url?.startsWith(CLIP_MODEL_BASE) ? url.slice(CLIP_MODEL_BASE.length).replace(/^\/+/, '') : '', asset = runtime ? COMPACT_RUNTIME_ASSET : COMPACT_MODEL_ASSETS[file];
  if (!asset) return fetchImpl(input, options);
  if ((options?.method || input?.method || '').toUpperCase() === 'HEAD') return new Response(null, { headers: { 'Content-Length': String(asset.bytes || 0) } });
  if (new Headers(options?.headers || input?.headers).get('range') === 'bytes=0-0' && asset.bytes) return new Response(new Uint8Array(1), { status: 206, headers: { 'Content-Length': '1', 'Content-Range': `bytes 0-0/${asset.bytes}`, 'Content-Type': 'application/octet-stream' } });
  const parts = []; let completed = 0;
  for (const part of asset.parts) {
    const res = await fetchImpl(new URL(part, CLIP_MODEL_BASE).href, options); if (!res.ok) throw new Error(`Could not download ${file} (${res.status}).`);
    const bytes = await readModelDownload(res, { onProgress: d => onProgress({ file, loaded: completed + d.loaded, total: asset.downloadBytes || (asset.parts.length === 1 ? d.total : 0), stage: 'downloading' }) });
    parts.push(bytes); completed += bytes.byteLength;
  }
  const blob = new Blob(parts); onProgress({ file, loaded: completed, total: completed, stage: 'verifying' });
  const bytes = asset.gzip ? await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer() : await blob.arrayBuffer();
  if (asset.bytes && bytes.byteLength !== asset.bytes) throw new Error(`Incomplete model file: ${file}.`);
  if (asset.sha256 && await sha256Hex(bytes) !== asset.sha256) throw new Error(`Model checksum failed: ${file}.`);
  return new Response(bytes, { headers: { 'Content-Length': String(bytes.byteLength), 'Content-Type': file.endsWith('.json') ? 'application/json' : file.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' } });
}
