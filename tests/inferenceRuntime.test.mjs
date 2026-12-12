import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import { inferenceQueue, sharedInferenceScope, createInferenceTimings, getInferenceTimings, recordInferenceTimings } from '../js/services/inferenceRuntime.js';
import { handleModelCacheRequest } from '../js/services/modelStorage.js';
import { withGlobals, makeStorage } from './helpers/testEnv.mjs';

async function sharedFixture(t) {
  const registry = new Map(), channels = new Set(), created = [], connections = [];
  class Control {
    constructor(name) { this.name = name; channels.add(this); }
    postMessage(data) { for (const c of [...channels]) if (c !== this && c.name === this.name) queueMicrotask(() => c.onmessage?.({ data })); }
    close() { channels.delete(this); }
  }
  withGlobals(t, {
    BroadcastChannel: Control,
    localStorage: makeStorage(),
    Worker: class { constructor() { assert.fail('Shared inference must not create a dedicated model copy.'); } },
    SharedWorker: class {
      constructor(url, { name }) {
        let model = registry.get(name);
        if (!model) {
          const scope = { BroadcastChannel: Control, close() { model.closed = true; registry.delete(name); } };
          const channel = sharedInferenceScope(scope, String(url).includes('meaning') ? 'meaning' : 'clip');
          model = { name, scope, channel, requests: [], closed: false };
          channel.onmessage = ({ data }) => model.requests.push(data);
          registry.set(name, model); created.push(model);
        }
        const { port1, port2 } = new MessageChannel();
        this.port = port1;
        model.scope.onconnect({ ports: [port2] });
      }
    },
  });
  const id = crypto.randomUUID();
  const [main, quick] = await Promise.all([import(`../js/services/inferenceRuntime.js?main=${id}`), import(`../js/services/inferenceRuntime.js?quick=${id}`)]);
  const connect = (win, kind = 'clip', opts) => { const c = win.createInferenceWorker(kind, opts); connections.push(c); return c; };
  const waitFor = async pred => { for (let i = 0; i < 200; i++) { if (pred()) return; await new Promise(r => setTimeout(r, 1)); } assert.ok(pred(), 'Expected a shared-worker message.'); };
  t.after(() => {
    for (const c of connections) c.terminate();
    for (const c of [...channels]) for (const kind of ['clip', 'meaning']) c.postMessage({ type: 'reset', kind });
  });
  return { main, quick, registry, created, connect, waitFor };
}

test('Main and Quick Add share one model per role and isolate colliding request IDs', async t => {
  const env = await sharedFixture(t);
  const main = env.connect(env.main), quick = env.connect(env.quick);
  const mainM = env.connect(env.main, 'meaning'), quickM = env.connect(env.quick, 'meaning');
  const mainV = env.connect(env.main, 'clip', { role: 'vision', slot: 1 }), quickV = env.connect(env.quick, 'clip', { role: 'vision', slot: 1 });
  assert.equal(env.created.length, 3, 'six window connections share three loaded worker contexts');
  const recv = [[], []]; main.onmessage = e => recv[0].push(e.data); quick.onmessage = e => recv[1].push(e.data);
  main.postMessage({ id: 1, type: 'texts', payload: { texts: ['main'] } });
  quick.postMessage({ id: 1, type: 'texts', payload: { texts: ['quick'] } });
  const model = env.created[0];
  await env.waitFor(() => model.requests.length === 2);
  assert.notEqual(model.requests[0].id, model.requests[1].id);
  for (const r of model.requests) model.channel.postMessage({ id: r.id, result: r.payload.texts });
  await env.waitFor(() => recv.every(a => a.length === 1));
  assert.deepEqual(recv, [[{ id: 1, result: ['main'] }], [{ id: 1, result: ['quick'] }]]);
  main.terminate(); mainM.terminate(); mainV.terminate();
  await new Promise(setImmediate);
  assert.ok(env.created.every(m => !m.closed), 'Quick Add keeps every shared model alive');
  quick.postMessage({ id: 2, type: 'texts', payload: { texts: ['still open'] } });
  await env.waitFor(() => model.requests.length === 3);
  model.channel.postMessage({ id: model.requests[2].id, result: 'ready' });
  await env.waitFor(() => recv[1].length === 2);
  assert.equal(recv[1][1].result, 'ready');
  quick.terminate(); quickM.terminate(); quickV.terminate();
  await env.waitFor(() => env.created.every(m => m.closed));
});

test('cancelling one window discards only its result and queued request', async t => {
  const env = await sharedFixture(t), main = env.connect(env.main), quick = env.connect(env.quick);
  const recv = [[], []]; main.onmessage = e => recv[0].push(e.data); quick.onmessage = e => recv[1].push(e.data);
  main.postMessage({ id: 7, type: 'image', payload: { blob: new Blob(['pixels'], { type: 'image/jpeg' }) } });
  quick.postMessage({ id: 7, type: 'image', payload: { blob: new Blob(['other pixels'], { type: 'image/jpeg' }) } });
  const model = env.created[0];
  await env.waitFor(() => model.requests.length === 2);
  const mReq = model.requests.find(r => r.payload.blob.size === 6), qReq = model.requests.find(r => r.payload.blob.size !== 6);
  main.postMessage({ type: 'cancel', id: 7 });
  await env.waitFor(() => model.requests.some(r => r.type === 'cancel'));
  model.channel.postMessage({ id: mReq.id, result: 'cancelled result' });
  model.channel.postMessage({ id: qReq.id, result: 'quick result' });
  await env.waitFor(() => recv[1].length === 1);
  assert.deepEqual(recv, [[], [{ id: 7, result: 'quick result' }]]);
});

test('model-cache loading moves to the remaining window when its first bridge closes', async t => {
  const env = await sharedFixture(t), main = env.connect(env.main), quick = env.connect(env.quick);
  const first = [], second = [], replies = [];
  main.onmessage = ({ data }) => first.push(data);
  quick.onmessage = ({ data }) => second.push(data);
  const model = env.created[0];
  model.channel.addEventListener('message', ({ data }) => { if (data.type === 'model-cache-result') replies.push(data); });
  model.channel.postMessage({ type: 'model-cache', cache: 'keepvocab-clip-model-v3', cacheId: 1, operation: 'match', url: 'https://weights.test/model' });
  await env.waitFor(() => first.length === 1);
  main.terminate();
  await env.waitFor(() => second.length === 1);
  withGlobals(t, { caches: { open: async () => ({ match: async () => new Response('model bytes') }) } });
  await handleModelCacheRequest(quick, second[0]);
  await env.waitFor(() => replies.length === 1);
  assert.equal(new TextDecoder().decode(replies[0].result.bytes), 'model bytes');
  assert.equal(first[0].sharedCacheToken, second[0].sharedCacheToken);
  assert.equal(model.closed, false);
});

test('explicit model removal invalidates windows for that model and immediate re-enable uses a fresh generation', async t => {
  const env = await sharedFixture(t), mainM = env.connect(env.main, 'meaning'), quickM = env.connect(env.quick, 'meaning'), clip = env.connect(env.main);
  const errors = []; mainM.onerror = e => errors.push(e.message); quickM.onerror = e => errors.push(e.message);
  env.main.resetInferenceWorkers('meaning');
  await env.waitFor(() => errors.length === 2);
  assert.ok(errors.every(m => /disabled or removed/.test(m)));
  assert.equal(env.created[0].closed, true);
  assert.equal(env.created[1].closed, false, 'image inference is unaffected');
  env.connect(env.quick, 'meaning');
  assert.equal(env.created.length, 3);

  const oldErrors = [], replies = []; clip.onerror = e => oldErrors.push(e.message);
  env.main.resetInferenceWorkers('clip');
  const replacement = env.connect(env.quick);
  replacement.onmessage = ({ data }) => replies.push(data);
  replacement.onerror = e => assert.fail(e.message);
  assert.equal(env.created.length, 4);
  replacement.postMessage({ id: 1, type: 'texts', payload: { texts: ['new request'] } });
  await env.waitFor(() => oldErrors.length && env.created[3].requests.length);
  env.created[3].channel.postMessage({ id: env.created[3].requests[0].id, result: 'ready' });
  await env.waitFor(() => replies.length === 1);
  assert.equal(replies[0].result, 'ready');
});

test('cancelling queued and active inference leaves the next request usable', async () => {
  const started = [], replies = []; let finish;
  const gate = new Promise(r => { finish = r; });
  const dispatch = inferenceQueue({ postMessage: r => replies.push(r) }, async (req, current) => {
    started.push(req.text); await gate; return current() ? req.text : 'cancelled';
  }, { drain: () => [] });
  dispatch({ data: { id: 1, text: 'running' } });
  await Promise.resolve();
  dispatch({ data: { id: 2, text: 'queued' } });
  for (const id of [1, 2, 99]) dispatch({ data: { type: 'cancel', id } });
  const replacement = dispatch({ data: { id: 1, text: 'replacement' } });
  finish(); await replacement;
  assert.deepEqual(started, ['running', 'replacement']);
  assert.deepEqual(replies, [{ id: 1, result: 'replacement', timings: [] }]);
});

test('inference timings separate initialization and first/later forwards and stay bounded to scalars', async () => {
  let clock = 0;
  const timer = createInferenceTimings('clip', { now: () => clock });
  const op = async () => { clock += 5; return 42; };
  assert.equal(await timer.measure('initialize', op), 42);
  assert.equal(await timer.measure('image-forward', op, { batch: 2 }), 42);
  await timer.measure('image-forward', op, { batch: 1 });
  assert.deepEqual(timer.drain().map(r => [r.stage, r.ms, r.first]), [['initialize', 5, undefined], ['image-forward', 5, true], ['image-forward', 5, false]]);
  assert.deepEqual(timer.drain(), []);
  await assert.rejects(timer.measure('text-forward', async () => { throw new Error('backend failure'); }), /backend/);
  assert.equal(timer.drain()[0].first, true);

  const mTimer = createInferenceTimings('meaning', { now: () => 1 });
  for (let i = 0; i < 100; i++) await mTimer.measure('meaning-forward', async () => 0, { batch: 8 });
  const rows = mTimer.drain(); assert.equal(rows.length, 64);
  recordInferenceTimings(rows.map(r => ({ ...r, text: 'private definition', url: 'private image' })));
  recordInferenceTimings([{ model: 'clip', stage: 'other', ms: 5 }, { model: 'clip', stage: 'initialize', ms: NaN }]);
  const recent = getInferenceTimings(); assert.equal(recent.length, 64);
  assert.ok(recent.every(r => !('text' in r) && !('url' in r)));
  recent[0].ms = -1; assert.equal(getInferenceTimings()[0].ms, 0);
});
