import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { referenceEmbedding, referenceFeatures, referenceLengthFeatures, referenceProbability } from '../js/services/meaningText.js';
import { consolidateEntrySenses, groupEntrySensesLocally, meaningPairKey } from '../js/services/localSenseGrouping.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { inferenceQueue, createInferenceTimings } from '../js/services/inferenceRuntime.js';
import * as config from '../js/ml/meaningConfig.js';
import { withGlobals } from './helpers/testEnv.mjs';

const { MEANING_MODEL_ID, MEANING_MODEL_TAG, MEANING_MODEL_BASE, MEANING_MODEL_SHA256, MEANING_SCORER_SHA256, MEANING_MERGE_THRESHOLD, MEANING_REVIEW_THRESHOLD, MEANING_CACHE, MEANING_MODEL_ASSETS } = config;
const mkSense = (id, definition, word = 'begin', partOfSpeech = 'verb') => ({ id, word, partOfSpeech, definition });
const senses = [mkSense('a', 'To commence.'), mkSense('b', 'To start doing something.'), mkSense('c', 'To stop doing something.')];
const localGroup = (list, extra = {}, word = 'begin') => groupEntrySensesLocally({ word, senses: list }, { storage: null, meaningLearningState: { records: [] }, ...extra });

test('reference pooling retains context while token matching masks the first-colon prefix, specials and padding', () => {
  const encoded = referenceEmbedding([[1, 0], [0, 1], [1, 1], [3, 0], [0, 2], [8, 8]], [101, 8, 9, 10, 102, 0], [1, 1, 1, 1, 1, 0], new Set([0, 101, 102]), 9);
  assert.deepEqual(encoded.ids, [10]); assert.deepEqual(encoded.tokens, [[1, 0]]);
  assert.ok(Math.abs(encoded.pooled[0] - 5 / Math.sqrt(41)) < 1e-12);
  assert.deepEqual(referenceEmbedding([[0, 1], [1, 0]], [10, 9], [1, 1], new Set(), 9).ids, [10, 9]);
});
test('five features are symmetric; IDF changes only the mean and quantiles interpolate', () => {
  const a = { pooled: [1, 0], ids: [1, 2, 3], tokens: [[1, 0], [0, 1], [-1, 0]] }, b = { pooled: [1, 0], ids: [4], tokens: [[1, 0]] };
  const scorer = { idfLookup: { 1: 3, 2: 1 }, defaultIdf: 2, weights: [1, 2, 3, 4, 5], bias: -2 }, features = referenceFeatures(a, b, scorer);
  assert.deepEqual(features, referenceFeatures(b, a, scorer)); assert.deepEqual(features, [1, (1 / 6 + 1) / 2, 0, .25, 1 / 3]);
  const other = referenceFeatures(a, b, { ...scorer, idfLookup: {}, defaultIdf: 1 });
  assert.notEqual(other[1], features[1]); assert.deepEqual(other.filter((_, i) => i !== 1), features.filter((_, i) => i !== 1));
  assert.ok(referenceProbability(features, scorer) > 0 && referenceProbability(features, scorer) < 1);
});
test('v8 Min/MaxLen uses symmetric full-gloss word counts and training-only float32 scaling', () => {
  const scaler = { mean: [1.961212396621704, 2.4570188522338867], std: [.45669472217559814, .4575444161891937] };
  const short = "can't well-known l’esprit café_2 ⅓", long = 'word '.repeat(140);
  const expected = [5, 140].map((c, i) => Math.fround(Math.fround(Math.fround(Math.log1p(c)) - scaler.mean[i]) / scaler.std[i]));
  assert.deepEqual(referenceLengthFeatures(short, long, scaler), expected); assert.deepEqual(referenceLengthFeatures(long, short, scaler), expected);
  assert.deepEqual(referenceLengthFeatures('', '', { mean: [0, 0], std: [1, 1] }), [0, 0]);
  assert.deepEqual(referenceLengthFeatures('İstanbul', 'İstanbul', { mean: [0, 0], std: [1, 1] }), [Math.fround(Math.log1p(1)), Math.fround(Math.log1p(1))]);
  assert.throws(() => referenceLengthFeatures(undefined, short, scaler), /Full meaning texts/);
  assert.throws(() => referenceLengthFeatures(short, long, { mean: [0, 0], std: [0, 1] }), /scaler/);
});
test('v8 scorer consumes all seven features, including tokenless fallback, and rejects incomplete vectors', () => {
  const encoded = { pooled: [1, 0], ids: [1], tokens: [[1, 0]] };
  const scorer = { variant: 'plus_log_min_max_words', weights: [0, 0, 0, 0, 0, 1, 1], bias: 0, idfLookup: {}, defaultIdf: 1, lengthScaler: { mean: [0, 0], std: [1, 1] } };
  const features = referenceFeatures(encoded, encoded, scorer, 'one', 'one two');
  assert.equal(features.length, 7); assert.deepEqual(features.slice(0, 5), [1, 1, 1, 1, 1]);
  assert.ok(Math.abs(referenceProbability(features, scorer) - 6 / 7) < 1e-7);
  assert.deepEqual(referenceFeatures({ ...encoded, ids: [], tokens: [] }, encoded, scorer, 'one', 'one two'), features);
  assert.throws(() => referenceFeatures(encoded, encoded, scorer), /Full meaning texts/);
  assert.throws(() => referenceProbability(features.slice(0, 5), scorer), /feature vector/);
});
test('local v8 encoder, scorer and tokenizer match their pinned asset hashes and invalidate v7 caches', async () => {
  assert.equal(MEANING_MODEL_ID, 'minilm-l6-v8-prefix-idf-bs16-minmax');
  assert.equal(MEANING_MODEL_ASSETS['onnx/model_fp16.onnx'].sha256, MEANING_MODEL_SHA256);
  assert.equal(MEANING_MODEL_ASSETS['scorer.json'].sha256, MEANING_SCORER_SHA256);
  assert.ok(MEANING_MODEL_TAG.includes(MEANING_SCORER_SHA256)); assert.ok(MEANING_CACHE.includes(MEANING_SCORER_SHA256.slice(0, 12)));
  assert.match(MEANING_CACHE, /^keepvocab-[a-z0-9-]{1,70}$/); assert.ok(MEANING_REVIEW_THRESHOLD <= MEANING_MERGE_THRESHOLD);
  for (const [filename, asset] of Object.entries(MEANING_MODEL_ASSETS)) {
    const bytes = await readFile(new URL(filename, MEANING_MODEL_BASE));
    assert.equal(bytes.length, asset.bytes, filename);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, filename);
  }
  const scorer = JSON.parse(await readFile(new URL('scorer.json', MEANING_MODEL_BASE)));
  assert.equal(scorer.variant, 'plus_log_min_max_words'); assert.equal(scorer.weights.length, 7); assert.equal(scorer.lengthScaler.mean.length, 2);
  assert.ok((await readFile(new URL('../scripts/build-web.mjs', import.meta.url), 'utf8')).includes("'models/meaning-minilm-v8'"));
});
test('v8 grouping uses the validation best-F1 boundary and retains every merged score for review', async () => {
  for (const [prob, count] of [[MEANING_MERGE_THRESHOLD - 1e-8, 2], [MEANING_MERGE_THRESHOLD, 1], [.49, 1]]) {
    const res = await localGroup(senses.slice(0, 2), { scoreMeaningPairs: async () => [prob] });
    assert.equal(res.senses.length, count); if (count === 1) assert.equal(res.meaningReviewScores.length, 1);
  }
});
test('reference inference uses its threshold, complete linkage, user overrides and model-specific cached scores', async () => {
  const storage = new MemoryStorage(), entry = { word: 'begin', senses }; let calls = 0;
  const opts = { storage, meaningLearningState: { records: [] }, scoreMeaningPairs: async (_s, pairs) => { calls++; assert.deepEqual(pairs, [[0, 1], [0, 2], [1, 2]]); return [.999, .2, .999]; } };
  const res = await groupEntrySensesLocally(entry, opts);
  assert.equal(res.senses.length, 2, 'complete linkage must reject the low A-C score'); assert.equal(res.meaningEquivalenceModel, MEANING_MODEL_TAG);
  assert.equal(res.meaningInference.comparedPairs, 3); assert.equal(res.meaningInference.scorer, 'reference-minilm');
  assert.equal((await groupEntrySensesLocally(entry, opts)).meaningInference.local, 'cached'); assert.equal(calls, 1);
  const key = meaningPairKey('begin', 'verb', senses[0].definition, senses[1].definition);
  const override = await groupEntrySensesLocally(res, { ...opts, reuseSemanticScoresOnly: true, meaningLearningState: { records: [{ source: 'user', key, label: 0 }] } });
  assert.ok(!override.senses.some(s => s.groupedSenses.some(x => x.id === 'a') && s.groupedSenses.some(x => x.id === 'b')));
  assert.equal((await groupEntrySensesLocally({ ...res, meaningEquivalenceModel: 'legacy-siglip' }, { ...opts, reuseSemanticScoresOnly: true })).senses.length, 3, 'legacy scores cannot cause new-model merges');
});
test('reference unavailable, cancelled or invalid scores never produce statistical merges', async () => {
  for (const scoreMeaningPairs of [async () => { throw new Error('not installed'); }, async () => [NaN], async () => [1.1]]) {
    const res = await localGroup(senses.slice(0, 2), { scoreMeaningPairs });
    assert.equal(res.senses.length, 2); assert.equal(res.meaningInference.comparedPairs, 0);
  }
  const below = await localGroup(senses.slice(0, 2), { scoreMeaningPairs: async () => [MEANING_MERGE_THRESHOLD - 1e-8] });
  assert.equal(below.senses.length, 2); assert.equal(below.meaningReviewScores.length, 0);
});
test('a Different meanings judgment keeps near-duplicate twins cleanly separated across high model scores', async () => {
  const calm = ['To make calm.', 'To become calm.', '(transitive) To make calm.', '(intransitive) To become calm.'].map((d, i) => mkSense('abcd'[i], d, 'calm'));
  const key = meaningPairKey('calm', 'verb', calm[0].definition, calm[1].definition);
  const res = await localGroup(calm, { meaningLearningState: { records: [{ source: 'user', label: 0, key, word: 'calm', partOfSpeech: 'verb', definitionA: calm[0].definition, definitionB: calm[1].definition }] }, scoreMeaningPairs: async (_s, pairs) => pairs.map(() => 0.999) }, 'calm');
  assert.equal(res.senses.length, 2); assert.deepEqual(res.senses.map(s => s.groupedSenses.map(g => g.id)), [['a', 'c'], ['b', 'd']]);
});
test('an uninstalled merge model reports unavailable instead of failed even when Web Workers exist', async t => {
  withGlobals(t, { Worker: class {} });
  const res = await localGroup(senses.slice(0, 2), { scoreMeaningPairs: async () => { throw Object.assign(new Error('Download the merge model in Settings to compare meanings locally.'), { code: 'NOT_INSTALLED' }); } });
  assert.equal(res.senses.length, 2); assert.equal(res.meaningInference.local, 'unavailable');
});
test('merge model download requires an explicit action, verifies bytes, reuses the install and clears it on removal', async t => {
  const assets = { ...MEANING_MODEL_ASSETS }, bytes = new TextEncoder().encode('download integrity fixture');
  for (const k of Object.keys(MEANING_MODEL_ASSETS)) delete MEANING_MODEL_ASSETS[k];
  MEANING_MODEL_ASSETS['config.json'] = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const files = new Map(), requests = []; let fetches = 0, workers = 0, terminated = 0, corrupt = true;
  withGlobals(t, {
    fetch: async () => { fetches++; return new Response(corrupt ? 'corrupt' : bytes); },
    caches: { open: async () => ({ match: async u => files.get(u)?.clone(), put: async (u, r) => { files.set(u, r.clone()); } }), delete: async () => { files.clear(); } },
    Worker: class {
      constructor() { workers++; }
      postMessage(d) { requests.push(d); queueMicrotask(() => this.onmessage({ data: { id: d.id, result: { model: MEANING_MODEL_TAG, ...(d.type === 'compare' ? { scores: d.pairs.map(() => .7) } : {}) } } })); }
      terminate() { terminated++; }
    }
  });
  const service = await import('../js/services/meaningReference.js?download-lifecycle-test');
  t.after(async () => { await service.removeMeaningModel(); for (const k of Object.keys(MEANING_MODEL_ASSETS)) delete MEANING_MODEL_ASSETS[k]; Object.assign(MEANING_MODEL_ASSETS, assets); });
  assert.equal(await service.preloadMeaningModel(), null); assert.equal(fetches, 0); assert.equal(workers, 0);
  await assert.rejects(service.downloadMeaningModel(), /checksum/); assert.equal(files.size, 0); assert.equal(service.getMeaningModelStatus().phase, 'error');
  corrupt = false; await service.downloadMeaningModel();
  assert.equal(service.getMeaningModelStatus().ready, true); assert.equal(fetches, 2); assert.equal(workers, 1);
  await service.downloadMeaningModel(); assert.equal(fetches, 2, 'an installed model is not downloaded again');
  await service.scoreReferenceMeaningPairs([{ sourceDefinition: '(countable) İstanbul.', definition: 'Ignored display text.' }, { definition: 'One two.' }], [[0, 1]]);
  assert.deepEqual(requests.at(-1).comparisonTexts, ['İstanbul.', 'One two.']); assert.deepEqual(requests.at(-1).texts, ['i̇stanbul.', 'one two.']);
  await service.removeMeaningModel(); assert.equal(files.size, 0); assert.equal(terminated, 1);
  assert.equal(await service.preloadMeaningModel(), null); assert.equal(fetches, 2); assert.equal(workers, 1);
});
test('reference grouping scores beyond 24 senses, propagates scores to near-duplicate twins, picks one merged definition, and avoids stripped raw duplicates', async () => {
  assert.equal(MEANING_MERGE_THRESHOLD, 0.42793698608875275);
  const raw = [mkSense('r0', '(transitive) To create.', 'make'), mkSense('r1', 'To build, construct, produce, or originate.', 'make'), ...Array.from({ length: 26 }, (_, i) => mkSense(`n${i}`, `Noun sense number ${i}.`, 'make', 'noun')), mkSense('r28', '(intransitive) To create.', 'make'), mkSense('r29', 'To form or manufacture.', 'make')];
  const isCreate = s => /To create\.|To build|To form/.test(s.definition);
  const res = await consolidateEntrySenses({ word: 'make', rawDictionarySenses: raw, senses: [{ ...mkSense('sense-0', 'To create.', 'make'), sourceDefinition: 'To create.' }] }, {
    storage: new MemoryStorage(), meaningLearningState: { records: [] },
    scoreMeaningPairs: async (batch, pairs) => { assert.ok(batch.length <= 24 && pairs.length <= 276, 'each RPC batch stays within worker limits'); return pairs.map(([a, b]) => isCreate(batch[a]) && isCreate(batch[b]) ? 0.905 : 0.1); }
  });
  assert.equal(res.senseConsolidation.originalCount, raw.length, 'stripped duplicate is not re-added'); assert.equal(res.meaningInference.local, 'ready');
  const cluster = res.senses.find(s => s.groupedSenses.some(g => g.id === 'r0'));
  assert.deepEqual(cluster.groupedSenses.map(g => g.id).sort(), ['r0', 'r1', 'r28', 'r29']);
  assert.ok(cluster.groupedSenses.some(g => g.definition === cluster.definition), 'merged group definition must be chosen from one of the merged meanings');
  assert.equal(cluster.sourceDefinitions.length, 4);
});
test('driveSync.unmergeWordMeanings splits a saved merged card into separate meanings while preserving primary stats', () => {
  const service = new DriveSyncService(new MemoryStorage());
  const saved = service.addWord({ word: 'work', partOfSpeech: 'noun', definition: 'Employment.', sourceDefinition: 'Employment.', box: 3, groupedSenses: [
    { id: 'w1', word: 'work', partOfSpeech: 'noun', definition: 'Employment.', sourceDefinition: 'Employment.' },
    { id: 'w2', word: 'work', partOfSpeech: 'noun', definition: 'Labour, occupation, job.', sourceDefinition: 'Labour, occupation, job.', sourceUrl: 'https://dictionary.test/work', attribution: 'Dictionary source', example: 'Looking for work.' }
  ] }, 'November 2026 Vocabulary');
  assert.equal(service.unmergeWordMeanings(saved.id).length, 2); assert.equal(service.getAllWords().length, 2);
  const primary = service.getAllWords().find(w => w.id === saved.id), secondary = service.getAllWords().find(w => w.id !== saved.id);
  assert.equal(primary.definition, 'Employment.'); assert.equal(primary.box, 3); assert.deepEqual(primary.groupedSenses, []);
  assert.equal(secondary.definition, 'Labour, occupation, job.'); assert.equal(secondary.example, 'Looking for work.');
  assert.equal(secondary.sourceUrl, 'https://dictionary.test/work'); assert.equal(secondary.attribution, 'Dictionary source'); assert.deepEqual(secondary.groupedSenses, []);
});
test('a slow install check is shared and cannot resurrect a removed merge model', async t => {
  let opens = 0, resolveProbe, started; const checking = new Promise(r => { started = r; });
  withGlobals(t, { Worker: class { constructor() { assert.fail('Removed model was started'); } }, caches: { open: async () => { opens++; return { has: () => new Promise(r => { resolveProbe = r; started(); }) }; }, delete: async () => true } });
  const service = await import('../js/services/meaningReference.js?interrupted-check');
  const warmup = service.preloadMeaningModel(), check = service.checkMeaningModelInstalled();
  await checking; assert.equal(opens, 1); assert.equal(service.getMeaningModelStatus().installed, false);
  await service.removeMeaningModel(); resolveProbe(true);
  assert.equal(await check, false); assert.equal(await warmup, null); assert.equal(service.getMeaningModelStatus().phase, 'not-installed');
});

async function createWorkerFixture() {
  const source = (await readFile(new URL('../scripts/meaning-worker.js', import.meta.url), 'utf8')).replace(/^import .*;\n/gm, '');
  const scorer = JSON.parse(await readFile(new URL('scorer.json', MEANING_MODEL_BASE))), calls = [], cacheRequests = []; let batchSize = 0;
  const tokenizer = Object.assign(b => { batchSize = b.length; return { input_ids: { tolist: () => b.map(() => [1, 2]) }, attention_mask: { tolist: () => b.map(() => [1, 1]) } }; }, { all_special_ids: [], convert_tokens_to_ids: () => 99 });
  const scope = { location: { href: 'https://localhost/js/ml/meaningWorker.bundle.js' }, postMessage() {} };
  vm.runInContext(source, vm.createContext({
    inferenceQueue, createInferenceTimings, ...config, MEANING_MODEL_BASE: 'https://localhost/models/meaning-minilm-v8/', self: scope,
    env: { fetch: () => { throw new Error('Unexpected network request'); }, backends: { onnx: { wasm: {} } } },
    referenceEmbedding, referenceFeatures, referenceProbability, URL, Map, Set, Promise,
    workerModelCache: cache => { assert.equal(cache, MEANING_CACHE); return { match: async u => { cacheRequests.push(u); return { ok: true, json: async () => scorer }; } }; },
    AutoTokenizer: { from_pretrained: async m => { calls.push(m); return tokenizer; } },
    AutoModel: { from_pretrained: async (m, o) => { calls.push(m); assert.equal(o.dtype, 'fp16'); assert.equal(o.device, 'wasm'); return async () => ({ last_hidden_state: { tolist: () => Array.from({ length: batchSize }, () => [[1, 0], [1, 0]]) } }); } }
  }));
  return { calls, cacheRequests, scorer, send: data => new Promise(resolve => { scope.postMessage = resolve; scope.onmessage({ data }); }) };
}
test('production v8 worker scores seven features with original full comparison texts and the local asset cache', async () => {
  const worker = await createWorkerFixture();
  const msg = { id: 1, type: 'compare', texts: ['i̇stanbul', 'word '.repeat(120)], comparisonTexts: ['İstanbul', 'word '.repeat(120)], pairs: [[0, 1], [1, 0]] };
  const res = await worker.send(msg);
  assert.equal(res.error, undefined); assert.equal(res.result.model, MEANING_MODEL_TAG);
  const encoded = { pooled: [1, 0], ids: [1, 2], tokens: [[1, 0], [1, 0]] };
  const expected = referenceProbability(referenceFeatures(encoded, encoded, worker.scorer, ...msg.comparisonTexts), worker.scorer);
  assert.deepEqual(Array.from(res.result.scores), [expected, expected]); assert.deepEqual(worker.calls, [MEANING_MODEL_ID, MEANING_MODEL_ID]);
  assert.deepEqual(worker.cacheRequests, ['https://localhost/models/meaning-minilm-v8/scorer.json']);
  assert.equal((await worker.send({ ...msg, id: 2 })).result.scores[0], expected); assert.equal(worker.calls.length, 2);
});
test('production v8 worker rejects requests that omit untruncated comparison texts', async () => {
  const res = await (await createWorkerFixture()).send({ id: 1, type: 'compare', texts: ['one', 'two'], pairs: [[0, 1]] });
  assert.equal(res.result, undefined); assert.match(res.error, /Invalid meaning comparison/);
});
