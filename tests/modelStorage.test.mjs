import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readdir, readFile, stat } from 'node:fs/promises';
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { modelStorageOperation, handleModelStorageRequest } from '../desktop/modelStorage.cjs';
import { modelCacheStorage, handleModelCacheRequest, readModelResponse, fetchCompactModelFile, readModelDownload, paintModelProgress } from '../js/services/modelStorage.js';
import { MEANING_CACHE } from '../js/ml/meaningConfig.js';
import { CLIP_MODEL_BASE, COMPACT_MODEL_ASSETS, COMPACT_RUNTIME_ASSET, CLIP_RUNTIME_URLS } from '../js/ml/clipConfig.js';
import { withGlobals } from './helpers/testEnv.mjs';

async function tempRoot(t, prefix = 'keepvocab-model-') {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

function attachNative(t, root, { caches = undefined, onOp } = {}) {
  withGlobals(t, {
    caches,
    fetch: (url, opts) => handleModelStorageRequest(root, new Request(new URL(url, 'http://127.0.0.1:8085'), opts)),
    keepVocabDesktop: { modelStorage: args => { onOp?.(args); return modelStorageOperation(root, args); } },
  });
}

test('native model cache migrates profile files, writes chunked files, and deletes owned dir', async t => {
  const root = await tempRoot(t);
  const legacy = new Map([['https://models.test/old', new Response('existing weights')]]);
  attachNative(t, root, {
    caches: { keys: async () => ['keepvocab-clip-model-v3'], open: async () => ({ match: async u => legacy.get(u)?.clone(), delete: async u => legacy.delete(u), keys: async () => [...legacy.keys()] }), delete: async () => {} },
  });
  const cache = await modelCacheStorage().open('keepvocab-clip-model-v3');
  assert.equal(await cache.has('https://models.test/old'), true);
  assert.equal(legacy.size, 0, 'successful migration removes the browser copy');
  assert.equal(await (await cache.match('https://models.test/old')).text(), 'existing weights');
  const bytes = new Uint8Array(2 * 1024 * 1024 + 33).fill(42);
  await cache.put('https://models.test/new', new Response(bytes, { headers: { 'content-length': String(bytes.length) } }));
  assert.deepEqual(new Uint8Array(await (await cache.match('https://models.test/new')).arrayBuffer()), bytes);
  assert.equal((await readdir(path.join(root, 'keepvocab-clip-model-v3'))).some(n => n.endsWith('.part')), false);
  await modelCacheStorage().delete('keepvocab-clip-model-v3');
  assert.deepEqual(await readdir(root), []);
});

test('native model storage rejects traversal and never exposes incomplete files', async t => {
  const root = await tempRoot(t);
  const args = { cache: 'keepvocab-meaning-model-v1', key: 'a'.repeat(64), token: 'b'.repeat(24) };
  await assert.rejects(modelStorageOperation(root, { ...args, action: 'write', cache: '../escape' }), /Invalid model cache/);
  await assert.rejects(modelStorageOperation(root, { ...args, action: 'write', key: '../escape' }), /Invalid model file key/);
  await modelStorageOperation(root, { ...args, action: 'write', offset: 0, data: Buffer.from('partial').toString('base64') });
  assert.deepEqual(await modelStorageOperation(root, { ...args, action: 'stat' }), {});
  await assert.rejects(modelStorageOperation(root, { ...args, action: 'commit', size: 100 }), /Incomplete/);
  await modelStorageOperation(root, { ...args, action: 'abort' });
});

test('v8 meaning cache works with native storage and worker bridge while rejecting legacy caches', async t => {
  attachNative(t, await tempRoot(t));
  const cache = await modelCacheStorage().open(MEANING_CACHE);
  const url = 'https://localhost/models/meaning-minilm-v8/scorer.json';
  await cache.put(url, new Response('v8 scorer'));
  const replies = [], worker = { postMessage: r => replies.push(r) };
  await handleModelCacheRequest(worker, { type: 'model-cache', cache: MEANING_CACHE, cacheId: 1, operation: 'match', url });
  assert.equal(await (await readModelResponse(replies[0].result)).text(), 'v8 scorer');
  await handleModelCacheRequest(worker, { type: 'model-cache', cache: 'keepvocab-meaning-model-v1', cacheId: 2, operation: 'match', url });
  assert.match(replies[1].error, /Unknown model cache/);
});

test('native binary routes reject partial, invalid, missing and removed files', async t => {
  const root = await tempRoot(t);
  const cache = 'keepvocab-clip-model-v3', key = 'a'.repeat(64), token = 'b'.repeat(24);
  const invoke = args => modelStorageOperation(root, { cache, key, token, ...args });
  const req = (suffix = `${cache}/${key}`, method = 'GET') => handleModelStorageRequest(root, new Request(`http://127.0.0.1:8085/_keepvocab_models/${suffix}`, { method }));
  await invoke({ action: 'write', offset: 0, data: Buffer.from('weights').toString('base64') });
  assert.equal((await req()).status, 404);
  await invoke({ action: 'commit', size: 7, url: 'https://models.test/model', headers: [['content-type', 'model/test']] });
  assert.equal(await (await req()).text(), 'weights');
  assert.equal((await req(undefined, 'HEAD')).headers.get('content-length'), '7');
  assert.equal((await req(undefined, 'POST')).status, 405);
  for (const suffix of ['../escape', `${cache}/${key}.json`, `${cache}/${key}.${token}.part`, `${cache}/wrong`]) assert.equal((await req(suffix)).status, 404);
  assert.equal((await invoke({ action: 'stat' })).readUrl, `/_keepvocab_models/${cache}/${key}`);
  await invoke({ action: 'delete' });
  assert.equal((await req()).status, 404);
});

test('binary read rejects errors, truncated or oversized responses and preserves metadata', async t => {
  const info = { readUrl: '/_keepvocab_models/committed', size: 7, headers: [['content-type', 'model/test']] };
  for (const body of ['short', 'too many bytes']) {
    withGlobals(t, { fetch: async () => new Response(body) });
    await assert.rejects((await readModelResponse(info)).arrayBuffer(), /stored model/i);
  }
  withGlobals(t, { fetch: async () => new Response(null, { status: 404 }) });
  await assert.rejects(readModelResponse(info), /could not be read/);
  withGlobals(t, { fetch: async (_u, opts) => { assert.equal(opts.cache, 'no-store'); return new Response('weights'); } });
  const res = await readModelResponse(info);
  assert.equal(res.headers.get('content-type'), 'model/test');
  assert.equal(await res.text(), 'weights');
});

test('native worker cache sends descriptor while browser cache transfers its owned buffer', async t => {
  const calls = [], root = await tempRoot(t);
  attachNative(t, root, { onOp: a => calls.push(a.action) });
  const cache = 'keepvocab-clip-model-v3', url = 'https://models.test/descriptor';
  await (await modelCacheStorage().open(cache)).put(url, new Response('weights'));
  calls.length = 0;
  const replies = [], worker = { postMessage: (data, transfer) => replies.push({ data, transfer }) };
  const request = { type: 'model-cache', cache, cacheId: 7, operation: 'match', url, sharedCacheToken: 42 };
  await handleModelCacheRequest(worker, request);
  assert.equal(replies[0].data.sharedCacheToken, 42);
  assert.equal(replies[0].data.result.size, 7);
  assert.equal(replies[0].data.result.bytes, undefined);
  assert.deepEqual(replies[0].transfer, []);
  assert.deepEqual(calls, ['stat']);
  withGlobals(t, { keepVocabDesktop: undefined, caches: { open: async () => ({ match: async () => new Response('browser weights') }) } });
  await handleModelCacheRequest(worker, request);
  assert.equal(replies[1].transfer[0], replies[1].data.result.bytes);
});

test('native cache streams bounded chunks and aborts a failed write without publishing it', async t => {
  const ops = [];
  withGlobals(t, { keepVocabDesktop: { modelStorage: async r => { ops.push(r.action); if (r.action === 'write' && r.offset) throw new Error('Storage full'); } } });
  const cache = await modelCacheStorage().open('keepvocab-clip-model-v3');
  const res = new Response(new Uint8Array(2 * 1024 * 1024 + 5));
  res.arrayBuffer = () => assert.fail('Native writes must stream the input');
  await assert.rejects(cache.put('https://models.test/large', res), /Storage full/);
  assert.deepEqual(ops, ['write', 'write', 'abort']);
});

test('compressed multipart download reconstructs canonical file and rejects corruption', async t => {
  const saved = COMPACT_MODEL_ASSETS['tokenizer.json'], body = Buffer.from('{"vocab":"all languages"}');
  const gz = gzipSync(body), split = Math.floor(gz.length / 2), calls = [];
  COMPACT_MODEL_ASSETS['tokenizer.json'] = { gzip: true, parts: ['one', 'two'], bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') };
  t.after(() => { COMPACT_MODEL_ASSETS['tokenizer.json'] = saved; });
  const partFetch = async u => { calls.push(u); return new Response(u.endsWith('one') ? gz.subarray(0, split) : gz.subarray(split)); };
  const probe = await fetchCompactModelFile(`${CLIP_MODEL_BASE}tokenizer.json`, { headers: { Range: 'bytes=0-0' } }, () => assert.fail('Metadata probe must not download'));
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get('content-range'), `bytes 0-0/${body.length}`);
  const res = await fetchCompactModelFile(`${CLIP_MODEL_BASE}tokenizer.json`, {}, partFetch);
  assert.equal(await res.text(), body.toString());
  assert.deepEqual(calls, [`${CLIP_MODEL_BASE}one`, `${CLIP_MODEL_BASE}two`]);
  COMPACT_MODEL_ASSETS['tokenizer.json'].sha256 = '0'.repeat(64);
  await assert.rejects(fetchCompactModelFile(`${CLIP_MODEL_BASE}tokenizer.json`, {}, partFetch), /checksum/);
  await assert.rejects(fetchCompactModelFile(`${CLIP_MODEL_BASE}tokenizer.json`, {}, async () => new Response('', { status: 404 })), /404/);
});

test('published shards contain a real model with pinned integrity below 220 MB', async () => {
  const root = new URL('../models/siglip2-compact-v1/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', root)));
  assert.equal(manifest.vocabularySize, 256000);
  assert.ok(manifest.downloadBytes < 220_000_000 && manifest.totalDownloadBytes < 220_000_000);
  assert.ok(manifest.files['onnx/text_model_q4f16.onnx'].bytes + manifest.files['onnx/vision_model_q4f16.onnx'].bytes < 220_000_000);
  const asset = COMPACT_MODEL_ASSETS['onnx/text_model_q4f16.onnx'];
  async function* chunks() { for (const p of asset.parts) { assert.ok((await stat(new URL(p, root))).size < 100_000_000); for await (const c of createReadStream(new URL(p, root))) yield c; } }
  const hash = createHash('sha256'); let bytes = 0;
  for await (const c of Readable.from(chunks()).pipe(createGunzip())) { hash.update(c); bytes += c.length; }
  assert.equal(bytes, asset.bytes);
  assert.equal(hash.digest('hex'), asset.sha256);
  const runtime = await fetchCompactModelFile(CLIP_RUNTIME_URLS[1], {}, async u => new Response(await readFile(new URL(new URL(u).pathname.split('/').at(-1), root))));
  assert.equal(runtime.headers.get('content-type'), 'application/wasm');
  assert.equal((await runtime.arrayBuffer()).byteLength, COMPACT_RUNTIME_ASSET.bytes);
});

test('download progress reports increasing bytes and paints transfer, preparation, and ready states', async () => {
  const updates = [], parts = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])];
  const stream = new ReadableStream({ pull(c) { parts.length ? c.enqueue(parts.shift()) : c.close(); } });
  const bytes = await readModelDownload(new Response(stream), { total: 5, onProgress: v => updates.push(v) });
  assert.deepEqual([...new Uint8Array(bytes)], [1, 2, 3, 4, 5]);
  assert.deepEqual([updates.at(-1).loaded, updates.at(-1).total], [5, 5]);
  assert.ok(updates.every((row, i) => !i || row.loaded >= updates[i - 1].loaded));

  const progress = { removeAttribute(n) { delete this[n]; } }, label = {};
  const el = { querySelector: s => (s === 'progress' ? progress : label) };
  paintModelProgress(el, { phase: 'downloading', downloadProgress: { stage: 'downloading', loaded: 50_000_000, total: 100_000_000 } });
  assert.equal(progress.value, 50_000_000); assert.match(label.textContent, /^50%/); assert.equal(el.hidden, false);
  paintModelProgress(el, { phase: 'loading', downloadProgress: { stage: 'verifying' } });
  assert.equal(progress.value, undefined); assert.equal(label.textContent, 'Verifying download…');
  paintModelProgress(el, { phase: 'ready' }); assert.equal(el.hidden, true);
});

test('service worker upgrades keep separately downloaded model files and other origin caches', async () => {
  const handlers = {}, deleted = []; let activated;
  const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const current = source.match(/const CACHE_NAME = '([^']+)'/)[1];
  vm.runInNewContext(source, {
    self: { location: { href: 'https://keepvocab.test/sw.js' }, addEventListener: (t, cb) => { handlers[t] = cb; }, clients: { claim() {} } },
    URL, caches: { keys: async () => ['keepvocab-v1', current, 'keepvocab-clip-model-v1', 'another-app'], delete: async k => deleted.push(k) },
  });
  handlers.activate({ waitUntil: p => { activated = p; } });
  await activated;
  assert.deepEqual(deleted, ['keepvocab-v1']);
});
