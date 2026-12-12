import { APP_VERSION } from './version.js';

export const INFERENCE_CONTROL_CHANNEL = `keepvocab-inference-control-${APP_VERSION}-v1`;
const scopes = new WeakMap(), connections = new Set(), generations = new Map(), recentTimings = [];
const GENERATION_KEY = 'keepvocab_inference_generation_v1';
const TIMING_STAGES = new Set(['initialize', 'text-forward', 'image-forward', 'meaning-forward', 'cache-read', 'thumbnail-prepare', 'image-ranking']);
let pagehideRegistered = false;

function ensurePagehide() {
  if (pagehideRegistered) return; pagehideRegistered = true;
  globalThis.addEventListener?.('pagehide', () => { for (const c of [...connections]) { c.terminate(); c.onerror?.({ message: 'The model connection closed when the page was hidden.' }); } });
}
const sharedGen = kind => { try { return JSON.parse(globalThis.localStorage?.getItem(GENERATION_KEY) || '{}')?.[kind] || generations.get(kind) || '0'; } catch { return generations.get(kind) || '0'; } };

export function createInferenceWorker(kind, { role = 'full', slot = 0 } = {}) {
  if (!['clip', 'meaning'].includes(kind)) throw new Error('Unknown inference model.');
  ensurePagehide();
  const url = new URL(kind === 'clip' ? '../ml/clipWorker.bundle.js' : '../ml/meaningWorker.bundle.js', import.meta.url);
  if (typeof globalThis.SharedWorker === 'function') {
    let shared;
    try { shared = new SharedWorker(url, { type: 'module', name: `keepvocab-${APP_VERSION}-${kind}-${role}-${slot}-${sharedGen(kind)}` }); } catch {}
    if (shared) {
      let closed = false; const port = shared.port;
      const conn = {
        onmessage: null, onerror: null,
        postMessage(data, transfer = []) { if (closed) throw new Error('The shared model connection is closed.'); port.postMessage(data, transfer); },
        terminate() { if (closed) return; closed = true; connections.delete(conn); try { port.postMessage({ type: 'inference-detach' }); } catch {} port.close(); }
      };
      const fail = err => { if (!closed) { conn.terminate(); conn.onerror?.({ message: err }); } };
      port.onmessage = ({ data }) => { if (!closed) data?.type === 'inference-error' ? fail(data.error) : conn.onmessage?.({ data }); };
      port.onmessageerror = () => fail('The shared model connection failed.');
      port.addEventListener('close', () => fail('The shared model connection closed.'));
      shared.onerror = e => { e.preventDefault?.(); fail(e.message || 'The shared model could not start.'); };
      port.start(); connections.add(conn); return conn;
    }
  }
  const worker = new Worker(url, { type: 'module' });
  worker.onmessageerror = () => worker.onerror?.({ message: 'The model response could not be read.' });
  return worker;
}
export function resetInferenceWorkers(kind) {
  if (typeof globalThis.SharedWorker !== 'function' || typeof globalThis.BroadcastChannel !== 'function') return;
  const gen = `${Date.now()}-${Math.random().toString(36).slice(2)}`; generations.set(kind, gen);
  try { globalThis.localStorage?.setItem(GENERATION_KEY, JSON.stringify({ ...JSON.parse(globalThis.localStorage?.getItem(GENERATION_KEY) || '{}'), [kind]: gen })); } catch {}
  const ch = new BroadcastChannel(INFERENCE_CONTROL_CHANNEL); ch.postMessage({ type: 'reset', kind }); ch.close();
}

export function sharedInferenceScope(scope, kind) {
  if (scopes.has(scope)) return scopes.get(scope);
  const ports = new Map(), requests = new Map(), cacheReqs = new Map(), listeners = new Set();
  let nextId = 0, nextCacheId = 0, closed = false, lastStatus, closeTimer;
  const control = scope.BroadcastChannel ? new scope.BroadcastChannel(INFERENCE_CONTROL_CHANNEL) : null;
  const send = (port, data) => { try { port.postMessage(data); return true; } catch { return false; } };
  const dispatch = data => { for (const l of listeners) l({ data }); channel.onmessage?.({ data }); };
  const channel = {
    onmessage: null, addEventListener(t, l) { if (t === 'message') listeners.add(l); },
    postMessage(data) {
      if (closed) return;
      if (data.type === 'model-cache') { const r = { token: ++nextCacheId, data, port: null, tried: new Set(), timer: null }; cacheReqs.set(r.token, r); sendCache(r); return; }
      if (data.type === 'status') { lastStatus = data; for (const p of [...ports.keys()]) if (!send(p, data)) detach(p); return; }
      const req = requests.get(data.id); if (!req) return;
      requests.delete(data.id); ports.get(req.port)?.delete(req.id);
      if (!send(req.port, { ...data, id: req.id })) detach(req.port);
    }
  };
  function close(reason) {
    if (closed) return; closed = true; clearTimeout(closeTimer);
    for (const r of cacheReqs.values()) clearTimeout(r.timer);
    cacheReqs.clear(); requests.clear();
    for (const p of ports.keys()) { if (reason) send(p, { type: 'inference-error', error: reason }); p.close(); }
    ports.clear(); listeners.clear(); control?.close(); scope.close();
  }
  function detach(port) {
    const owned = ports.get(port); if (!owned) return;
    ports.delete(port);
    for (const id of owned.values()) { requests.delete(id); dispatch({ type: 'cancel', id }); }
    port.close();
    if (!ports.size) { closeTimer = setTimeout(() => { if (!ports.size) close(); }, 100); return; }
    for (const r of cacheReqs.values()) if (r.port === port) sendCache(r);
  }
  function sendCache(route) {
    clearTimeout(route.timer); if (closed || !cacheReqs.has(route.token)) return;
    const port = [...ports.keys()].find(p => !route.tried.has(p));
    if (!port) { cacheReqs.delete(route.token); dispatch({ type: 'model-cache-result', cache: route.data.cache, cacheId: route.data.cacheId, error: 'The model storage connection was closed or timed out.' }); return; }
    route.port = port; route.tried.add(port);
    if (!send(port, { ...route.data, sharedCacheToken: route.token })) { route.port = null; detach(port); sendCache(route); return; }
    route.timer = setTimeout(() => sendCache(route), 90_000); route.timer.unref?.();
  }
  scope.onconnect = ({ ports: connected }) => {
    for (const port of connected) {
      if (closed) { send(port, { type: 'inference-error', error: 'The shared model was stopped.' }); port.close(); continue; }
      clearTimeout(closeTimer); const owned = new Map(); ports.set(port, owned);
      port.addEventListener('message', ({ data }) => {
        if (closed || !ports.has(port) || !data) return;
        if (data.type === 'inference-detach') return detach(port);
        if (data.type === 'model-cache-result') { const r = cacheReqs.get(data.sharedCacheToken); if (!r || r.port !== port || r.data.cache !== data.cache || r.data.cacheId !== data.cacheId) return; clearTimeout(r.timer); cacheReqs.delete(r.token); dispatch(data); return; }
        if (data.type === 'cancel') { const id = owned.get(data.id); if (id === undefined) return; owned.delete(data.id); requests.delete(id); dispatch({ ...data, id }); return; }
        if (!Number.isSafeInteger(data.id) || owned.has(data.id)) return;
        const id = ++nextId; owned.set(data.id, id); requests.set(id, { port, id: data.id }); dispatch({ ...data, id });
      });
      port.addEventListener('messageerror', () => detach(port)); port.addEventListener('close', () => detach(port)); port.start();
      if (lastStatus && !send(port, lastStatus)) detach(port);
      for (const r of cacheReqs.values()) if (!ports.has(r.port)) sendCache(r);
    }
  };
  if (control) control.onmessage = ({ data }) => { if (data?.type === 'reset' && data.kind === kind) close('The shared model was disabled or removed.'); };
  scopes.set(scope, channel); return channel;
}

export function inferenceQueue(channel, run, timings) {
  let tail = Promise.resolve(); const active = new Map();
  return ({ data }) => {
    if (data.type === 'model-cache-result') return;
    if (data.type === 'cancel') { active.delete(data.id); return; }
    const id = data.id; if (!Number.isSafeInteger(id) || active.has(id)) return;
    active.set(id, data); const current = () => active.get(id) === data;
    const op = tail.then(async () => {
      if (!current()) return;
      let reply; try { reply = { result: await run(data, current) }; } catch (e) { reply = { error: e?.message || 'Local model inference failed.' }; }
      const samples = timings.drain(); if (!current()) return;
      active.delete(id); channel.postMessage({ id, ...reply, timings: samples });
    });
    return tail = op.catch(() => {});
  };
}

export function recordInferenceTimings(rows) {
  if (!Array.isArray(rows)) return;
  for (const r of rows) {
    if (!['clip', 'meaning'].includes(r?.model) || !TIMING_STAGES.has(r.stage) || !Number.isFinite(r.ms) || r.ms < 0) continue;
    const safe = { model: r.model, stage: r.stage, ms: r.ms };
    for (const k of ['first', 'batch', 'bytes']) if (typeof r[k] === 'boolean' || Number.isFinite(r[k])) safe[k] = r[k];
    recentTimings.push(safe);
  }
  recentTimings.splice(0, Math.max(0, recentTimings.length - 64));
}
export const getInferenceTimings = () => recentTimings.map(r => ({ ...r }));
export function createInferenceTimings(model, { now = () => performance.now() } = {}) {
  const rows = [], seen = new Set();
  const start = (stage, details = {}) => { const began = now(); let done = false; return () => { if (!done) { done = true; rows.push({ model, stage, ms: Math.max(0, now() - began), ...details }); rows.splice(0, Math.max(0, rows.length - 64)); } }; };
  const measure = async (stage, op, details = {}) => {
    const fwd = stage.endsWith('-forward'), finish = start(stage, { ...details, ...(fwd ? { first: !seen.has(stage) } : {}) });
    try { const r = await op(); if (fwd) seen.add(stage); return r; } finally { finish(); }
  };
  measure.start = start; return { measure, drain: () => rows.splice(0) };
}

export function createWorkerRpc() {
  let nextId = 0; const pending = new Map();
  const clear = id => { const item = pending.get(id); if (!item) return null; pending.delete(id); clearTimeout(item.timer); item.cleanup(); return item; };
  const settle = (data, source, { onSuccess, validate } = {}) => {
    const item = pending.get(data.id); if (!item || (source && item.target !== source)) return false;
    clear(data.id);
    if (data.error) item.reject(Object.assign(new Error(data.error), data.backendFailure ? { backendFailure: true } : {}));
    else { const bad = validate?.(data.result); if (bad) item.reject(new Error(bad)); else { onSuccess?.(data.result); item.resolve(data.result); } }
    return true;
  };
  const send = (target, payload, { signal, timeoutMs = 90_000, onTimeout, cancelMessage = 'Cancelled.', rawMessage } = {}) => new Promise((resolve, reject) => {
    const id = ++nextId, message = rawMessage ? rawMessage(id) : { id, ...payload };
    const abort = () => { const item = clear(id); (item?.target || target)?.postMessage({ type: 'cancel', id }); if (item) reject(signal.reason || new Error(cancelMessage)); };
    const handleTimeout = () => { const item = pending.get(id); if (item) onTimeout?.(id, item); };
    pending.set(id, { resolve, reject, timer: setTimeout(handleTimeout, timeoutMs), timeoutMs, onTimeout: handleTimeout, target, message, cleanup: () => signal?.removeEventListener('abort', abort) });
    signal?.addEventListener('abort', abort, { once: true });
    try { target.postMessage(message); } catch (error) { clear(id); reject(error); }
  });
  return { pending, nextId: () => ++nextId, clear, settle, send, rejectAll: err => { for (const id of [...pending.keys()]) clear(id)?.reject(err); } };
}
