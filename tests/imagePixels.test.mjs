import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareImageThumbnails, fullFrameGeometry, fullFrameImage, centerCropGeometry, centerCropImage, createImageScoringSession } from '../js/services/imagePixels.js';
import { safeImageUrl, safeImageSourceUrl, savedWordImage } from '../js/utils/imageUrls.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';

const candidate = id => ({ url: `https://images.example/${id}.jpg` });
const jpeg = (body = 'source') => new Response(body, { headers: { 'content-type': 'image/jpeg' } });
const smallDecode = async () => ({ width: 80, height: 60 });
const imgBlob = text => new Blob([text], { type: 'image/jpeg' });

test('binary thumbnails reuse immutable bytes, prefer previews, and resize large images proportionally', async () => {
  let calls = 0;
  const binOpts = { fetchImpl: async () => { calls++; return jpeg('exact binary pixels'); }, decode: smallDecode };
  const [first] = await prepareImageThumbnails([candidate('binary')], binOpts);
  assert.ok(first.blob instanceof Blob);
  assert.equal(first.inlineData, undefined);
  assert.equal(await first.blob.text(), 'exact binary pixels');
  const [again] = await prepareImageThumbnails([candidate('binary')], binOpts);
  assert.equal(again.blob, first.blob);
  assert.equal(calls, 1);

  const requested = [];
  const previewImg = [{ ...candidate('full'), thumbnailUrl: 'https://images.example/preview.jpg' }];
  const prevRes = await prepareImageThumbnails(previewImg, {
    fetchImpl: async (url, opts) => { requested.push(url); assert.equal(opts.mode, 'cors'); assert.equal(opts.credentials, 'omit'); return jpeg(); },
    decode: smallDecode, resize: () => assert.fail('Small image bytes should be preserved'),
  });
  assert.deepEqual(requested, [previewImg[0].thumbnailUrl]);
  assert.equal(prevRes[0].candidate, previewImg[0]);
  assert.deepEqual([prevRes[0].candidateId, prevRes[0].index, prevRes[0].byteLength, prevRes[0].blob.type], [0, 0, 6, 'image/jpeg']);
  assert.equal(await prevRes[0].blob.text(), 'source');

  let decoded = 0, closed = 0;
  const resized = await prepareImageThumbnails([candidate('resize')], {
    maxDimension: 2000, fetchImpl: async () => jpeg(),
    decode: async blob => { decoded++; const t = await blob.text(); return { ...(t === 'source' ? { width: 1200, height: 600 } : JSON.parse(t)), close: () => closed++ }; },
    resize: async (_img, { width, height }) => { assert.deepEqual([width, height], [384, 192]); return new Blob([JSON.stringify({ width, height })], { type: 'image/jpeg' }); },
  });
  assert.deepEqual([decoded, closed, resized[0].width, resized[0].height], [2, 2, 384, 192]);
});

test('thumbnail preparation rejects decode/resize/protocol/size/stream/timeout failures cleanly', async () => {
  for (const failure of ['decode', 'dimensions', 'bytes']) {
    let decodes = 0;
    const res = await prepareImageThumbnails([candidate(failure)], {
      maxBytes: 20, fetchImpl: async () => jpeg(),
      decode: async () => { if (failure === 'decode') throw new Error('bad image'); decodes++; return { width: 1000, height: 1000 }; },
      resize: async () => new Blob([failure === 'bytes' ? 'x'.repeat(21) : 'bad dimensions'], { type: 'image/jpeg' }),
    });
    assert.deepEqual(res, []);
    if (failure === 'dimensions') assert.equal(decodes, 2);
  }

  let cancelled = 0, calls = 0;
  const bad = [candidate('svg'), candidate('size'), candidate('stream'), { url: 'file:///private/secret.jpg' }];
  const invalid = await prepareImageThumbnails(bad, {
    maxSourceBytes: 4,
    fetchImpl: async url => {
      calls++;
      if (url.endsWith('/svg.jpg')) return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      if (url.endsWith('/size.jpg')) return new Response('large', { headers: { 'content-type': 'image/jpeg', 'content-length': '3000000' } });
      return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(3)); }, cancel() { cancelled++; } }), { headers: { 'content-type': 'image/jpeg' } });
    },
    decode: () => assert.fail('Invalid downloads must not be decoded'),
  });
  assert.deepEqual(invalid, []);
  assert.deepEqual([calls, cancelled], [3, 1]);

  let signal;
  const hung = await prepareImageThumbnails([candidate('hung')], { timeoutMs: 5, fetchImpl: async (_u, o) => { signal = o.signal; return new Promise(() => {}); }, decode: smallDecode });
  assert.deepEqual(hung, []);
  assert.equal(signal.aborted, true);
});

test('thumbnail batching caps concurrency, deduplicates inflight, handles aborts, bounds LRU, and prefers uncropped original', async () => {
  let active = 0, maxActive = 0, calls = 0;
  const batch = await prepareImageThumbnails(Array.from({ length: 10 }, (_, i) => candidate(i)), {
    limit: 100,
    fetchImpl: async url => { calls++; active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 2)); active--; if (url.endsWith('/1.jpg')) throw new TypeError('CORS failure'); return jpeg(); },
    decode: smallDecode,
  });
  assert.deepEqual([calls, maxActive, batch.map(i => i.candidateId)], [4, 2, [0, 2, 3]]);

  let sharedCalls = 0, resolveFetch, fetchSignal;
  const sharedOpts = { fetchImpl: (_u, o) => { sharedCalls++; fetchSignal = o.signal; return new Promise(r => { resolveFetch = r; }); }, decode: smallDecode };
  const c1 = new AbortController();
  const p1 = prepareImageThumbnails([candidate('shared')], { ...sharedOpts, signal: c1.signal });
  const p2 = prepareImageThumbnails([candidate('shared')], sharedOpts);
  c1.abort();
  assert.deepEqual(await p1, []); assert.equal(fetchSignal.aborted, false);
  resolveFetch(jpeg());
  assert.equal((await p2).length, 1); assert.equal(sharedCalls, 1);
  const cached = await prepareImageThumbnails([candidate('shared')], sharedOpts);
  cached[0].blob = new Blob(['changed by caller']);
  assert.equal(await (await prepareImageThumbnails([candidate('shared')], sharedOpts))[0].blob.text(), 'source');
  assert.equal(sharedCalls, 1);

  let retryCalls = 0, retrySig;
  const retryOpts = { fetchImpl: async (_u, o) => { retryCalls++; retrySig = o.signal; return retryCalls === 1 ? new Promise(() => {}) : jpeg(); }, decode: smallDecode };
  const c2 = new AbortController();
  const aborted = prepareImageThumbnails([candidate('retry-aborted')], { ...retryOpts, signal: c2.signal });
  c2.abort();
  assert.deepEqual(await aborted, []); assert.equal(retrySig.aborted, true);
  assert.equal((await prepareImageThumbnails([candidate('retry-aborted')], retryOpts)).length, 1);
  assert.equal(retryCalls, 2);

  let lruCalls = 0;
  const lruOpts = { fetchImpl: async () => { lruCalls++; return jpeg(); }, decode: smallDecode };
  for (let i = 0; i < 33; i++) await prepareImageThumbnails([candidate(`lru-${i}`)], lruOpts);
  await prepareImageThumbnails([candidate('lru-32')], lruOpts); assert.equal(lruCalls, 33);
  await prepareImageThumbnails([candidate('lru-0')], lruOpts); assert.equal(lruCalls, 34);
  assert.deepEqual(await prepareImageThumbnails([candidate('zero')], { ...lruOpts, limit: 0 }), []); assert.equal(lruCalls, 34);

  for (const oversized of [false, true]) {
    const seen = [], photo = { url: `https://photos.test/full-${oversized}`, thumbnailUrl: `https://photos.test/preview-${oversized}` };
    const res = await prepareImageThumbnails([photo], {
      preferOriginal: true, maxSourceBytes: 20, decode: smallDecode,
      fetchImpl: async url => { seen.push(url); return url === photo.url && oversized ? new Response('big', { headers: { 'content-type': 'image/jpeg', 'content-length': '21' } }) : jpeg(); },
    });
    assert.deepEqual(seen, oversized ? [photo.url, photo.thumbnailUrl] : [photo.url]); assert.equal(res.length, 1);
  }
});

test('full-frame and center-crop preprocessing preserve geometry, edges, and neutral padding', async () => {
  assert.deepEqual(fullFrameGeometry(1600, 900), { width: 256, height: 144, left: 0, top: 56, size: 256 });
  assert.deepEqual(fullFrameGeometry(900, 1600), { width: 144, height: 256, left: 56, top: 0, size: 256 });
  assert.deepEqual(fullFrameGeometry(40, 20), { width: 40, height: 20, left: 108, top: 118, size: 256 });
  assert.throws(() => fullFrameGeometry(0, 2));

  class Raw { constructor(data, width, height, channels) { Object.assign(this, { data, width, height, channels }); } async resize() { return this; } }
  const src = new Raw(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 0]), 2, 1, 4);
  const image = await fullFrameImage(src, Raw, 4);
  const px = (x, y) => [...image.data.slice((y * 4 + x) * 3, (y * 4 + x) * 3 + 3)];
  assert.deepEqual(px(1, 1), [255, 0, 0]);
  assert.deepEqual(px(2, 1), [128, 128, 128]);
  assert.deepEqual(px(0, 0), [128, 128, 128]);
  assert.deepEqual(centerCropGeometry(100, 100, 0.68), { width: 68, height: 68, left: 16, top: 16 });
  const cropped = await centerCropImage(src, Raw, 4, 0.5);
  assert.deepEqual([cropped.width, cropped.height], [4, 4]);
});

test('scoring session shares embeddings by bytes/generation, clears cleanly, retries failures, and bounds size', async () => {
  const session = createImageScoringSession(); let calls = 0;
  const compute = async () => { calls++; return { fullVector: [1, 0], cropVector: [0, 1] }; };
  const [a, b] = await Promise.all([session.embed(imgBlob('same pixels'), 'encoder-v1', compute), session.embed(imgBlob('same pixels'), 'encoder-v1', compute)]);
  assert.equal(calls, 1); assert.equal(a, b);
  assert.equal(await session.embed(imgBlob('same pixels'), 'encoder-v1', compute), a); assert.equal(session.size, 1);
  await session.embed(imgBlob('same pixels'), 'encoder-v2', compute);
  await session.embed(imgBlob('different pixels'), 'encoder-v1', compute);
  assert.equal(calls, 3);
  session.clear(); assert.equal(session.size, 0); assert.equal(session.closed, true);
  await assert.rejects(session.embed(imgBlob('same pixels'), 'encoder-v1', compute), /ended/);
  await createImageScoringSession().embed(imgBlob('same pixels'), 'encoder-v1', compute);
  assert.equal(calls, 4);

  const s2 = createImageScoringSession(); let release, started;
  const began = new Promise(r => { started = r; });
  const pending = s2.embed(imgBlob('pending'), 'v1', () => { started(); return new Promise(r => { release = r; }); });
  await began; assert.equal(s2.size, 1);
  s2.clear(); assert.equal(s2.size, 0);
  release([1]); await assert.rejects(pending, /ended/); assert.equal(s2.size, 0);

  const s3 = createImageScoringSession();
  await assert.rejects(s3.embed(imgBlob('bad'), 'v1', () => { throw new Error('worker failed'); }), /failed/);
  assert.equal(s3.size, 0);
  assert.deepEqual(await s3.embed(imgBlob('bad'), 'v1', () => [1]), [1]);
  for (let i = 0; i < 120; i++) await s3.embed(imgBlob(String(i)), 'v1', () => [i]);
  assert.equal(s3.size, 96);
});

test('image URLs accept HTTPS and raster data URLs, reject unsafe inputs, and preserve metadata', () => {
  assert.equal(safeImageUrl(' https://images.test/photo.png '), 'https://images.test/photo.png');
  for (const fmt of ['jpeg', 'png', 'webp', 'gif']) {
    const url = `data:image/${fmt};base64,AAAA`;
    assert.equal(safeImageUrl(url), url);
  }
  assert.equal(safeImageUrl('data:image/PNG;base64, AA AA\n'), 'data:image/png;base64,AAAA');
  const upload = `data:image/webp;base64,${'A'.repeat(3_000_000)}`;
  assert.equal(safeImageUrl(upload), upload);

  for (const bad of [
    'javascript:alert(1)', 'http://images.test/a.png', 'file:///tmp/a.png', 'blob:https://images.test/id',
    'https://user:password@images.test/a.png', 'https://images.test:bad/a.png',
    'data:image/svg+xml;base64,AAAA', 'data:text/html;base64,AAAA',
    'data:image/png;base64,', 'data:image/png;base64,====', 'data:image/png;base64,A', 'data:image/png;base64,AAAA<script>',
  ]) assert.equal(safeImageUrl(bad), '', bad);

  const url = 'data:image/webp;base64,AAAA';
  const img = savedWordImage({ imageUrl: url, imageSourceUrl: 'javascript:alert(1)', imageAttribution: 'My upload', imageLicense: 'Personal', word: 'jump' });
  assert.deepEqual([img.url, img.thumbnailUrl, img.sourceUrl, img.attribution, img.license], [url, url, '', 'My upload', 'Personal']);
  assert.equal(safeImageSourceUrl(url), '');
  assert.equal(savedWordImage({ imageUrl: 'https://images.test/a.jpg' }).sourceUrl, 'https://images.test/a.jpg');
  assert.equal(savedWordImage({ imageUrl: 'javascript:alert(1)' }), null);
});

test('saved raster images survive add/edit/migration while unsafe image URLs are rejected or scrubbed', () => {
  for (const fmt of ['png', 'jpeg', 'webp', 'gif']) {
    const storage = new MemoryStorage(), service = new DriveSyncService(storage);
    const imageUrl = `data:image/${fmt};base64,AAAA`;
    const word = service.addWord({ word: 'apple', partOfSpeech: 'noun', definition: 'A round fruit.', imageUrl });
    assert.deepEqual([savedWordImage(word).url, savedWordImage(word).sourceUrl], [imageUrl, '']);
    service.updateWord(word.id, { imageUrl: 'https://example.com/apple.jpg', imageSourceUrl: 'https://example.com/credit' });
    const edited = service.updateWord(word.id, { imageUrl, imageSourceUrl: '' });
    assert.equal(savedWordImage(edited).url, imageUrl);
    const restored = new DriveSyncService(storage).getWords().find(item => item.id === word.id);
    assert.deepEqual([restored.imageUrl, savedWordImage(restored).sourceUrl], [imageUrl, '']);
  }

  const storage = new MemoryStorage(), service = new DriveSyncService(storage);
  const word = service.addWord({ word: 'apple', partOfSpeech: 'noun', definition: 'A round fruit.' });
  for (const imageUrl of ['javascript:alert(1)', 'data:image/svg+xml;base64,AAAA', 'https://user:password@example.com/apple.png']) {
    assert.throws(() => service.updateWord(word.id, { imageUrl }), /Image URL/);
  }
  assert.throws(() => service.updateWord(word.id, { imageSourceUrl: 'data:image/png;base64,AAAA' }), /Image source URL/);
  service.saveWords([{ ...word, imageUrl: 'data:image/svg+xml;base64,AAAA', imageSourceUrl: 'javascript:alert(1)' }]);
  const restored = new DriveSyncService(storage).getWords().find(item => item.id === word.id);
  assert.deepEqual([restored.imageUrl, restored.imageSourceUrl, savedWordImage(restored)], ['', '', null]);
});
