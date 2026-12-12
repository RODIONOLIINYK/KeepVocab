import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker as NodeWorker } from 'node:worker_threads';
import { CLIP_TAG, CLIP_DIMENSION, IMAGE_TRAINING_RECIPE, MOBILE_IMAGE_TRAINING_BUDGET_MS, getPretrainedInvariantHead } from '../js/ml/clipConfig.js';
import {
  PREFERENCE_DIMENSION, MAX_LABELS, COMPARISON_RECORD_MODEL, normalizedVector, cosine,
  preferenceFeatures, encodeFeatures, decodeFeatures, fitPreferences, updatePreferenceModel,
  preferenceProbability, mergeImageLearning,
} from '../js/services/imagePreferences.js';
import {
  IMAGE_PREPROCESSING, PERSONALIZER_INPUTS, PERSONALIZER_PARAMETERS, LEGACY_PERSONALIZER_VERSION,
  createPersonalizer, createPreferencePersonalizer, createPersonalizerScorer, isValidatedSemanticModel,
  isCurrentPersonalizer, validPersonalizer, personalizerInput, personalizerScore, personalizerLossAndGradient,
  encodeMeaning, imageDecisions, evaluatePersonalizer, fitImagePersonalizer, trainImagePersonalizer,
  splitImageDecisions, semanticDatasetPartitions, imageModelAcceptance, activeImageExamples, ImagePersonalizerTraining,
} from '../js/services/imagePersonalizer.js';
import {
  invariantFeatures, fitInvariantHead, validInvariantHead, cleanInvariantVector,
  equivalenceFeatures, fitEquivalenceHead, validEquivalenceHead, equivalenceProbability, validateLearnedHead,
} from '../js/services/learnedHeads.js';
import { rankEmbeddedImages, semanticScores, targetGatedCosine } from '../js/services/imageLearning.js';
import { ImageLearningHistoryStore, normalizeImageEvent } from '../js/services/imageLearningHistory.js';
import { MemoryStorage, mergeDriveSettings } from '../js/services/driveSync.js';
import { canAutoSelectImage, imageRankingAcceptance } from '../js/services/imagePolicy.js';
import { imageChoiceHistory } from './fixtures/imageChoices.mjs';
import { withGlobals } from './helpers/testEnv.mjs';

const basis = axis => Array.from({ length: CLIP_DIMENSION }, (_, i) => Number(i === axis));
const prefVec = (i, sem = { selected: 0.4, margin: 0.15, unwanted: 0.1 }) => preferenceFeatures(basis(i), sem);
const encFeat = axis => encodeFeatures(preferenceFeatures(basis(axis), { selected: 0.4, margin: 0.1, unwanted: 0.05 }));
const prefRec = (id, label, idx = label ? 0 : 1, updatedAt = '2026-10-22T10:00:00.000Z') => ({
  id, label, model: CLIP_TAG, features: encodeFeatures(prefVec(idx)), updatedAt,
});
const initialPrefs = Array.from({ length: 8 }, (_, i) => prefRec(String(i), i % 2));
const noPretrained = async () => ({ getPretrainedImageModel: () => null });

function semanticSeed() {
  const model = createPersonalizer();
  model.role = 'semantic';
  model.weights[model.weights.length - 1] = 0.2;
  model.genericValidation = { accepted: true, dataset: 'controlled-semantic-fixture' };
  return model;
}

async function historyStore(records = imageChoiceHistory()) {
  const imageHistory = new ImageLearningHistoryStore(new MemoryStorage(), undefined);
  await imageHistory.merge(records);
  return { imageHistory, getImageEvents: () => imageHistory.all() };
}

function memStore(records = imageChoiceHistory()) {
  let model = null;
  return { imageHistory: { ready: Promise.resolve(), resetAt: '', model: async () => model, saveModel: async v => { model = v; } }, getImageEvents: async () => records };
}

test('personalizer architecture, partitioning, backprop, acceptance guards, and frozen pretrained hidden layers', () => {
  const model = createPersonalizer();
  assert.equal(model.weights.length, PERSONALIZER_PARAMETERS);
  assert.equal(validPersonalizer(model), true);
  const input = personalizerInput(encFeat(0), encodeMeaning(basis(1)));
  assert.deepEqual([input.length, input[0], input[CLIP_DIMENSION + 1]], [PERSONALIZER_INPUTS, 1, 1]);
  assert.deepEqual(Array.from(input), Array.from(Float32Array.from([
    ...decodeFeatures(encFeat(0)).slice(0, CLIP_DIMENSION), ...basis(1), ...decodeFeatures(encFeat(0)).slice(CLIP_DIMENSION),
  ])));
  assert.ok(Math.abs(personalizerScore(model, encFeat(0), encodeMeaning(basis(1))) - personalizerScore(null, encFeat(0), encodeMeaning(basis(1)))) < 2e-8);

  const history = imageChoiceHistory();
  history.push({ ...history[0], id: 'another-pair', key: 'another-key', decisionId: 'second-choice', updatedAt: history[40].updatedAt });
  const split = splitImageDecisions(history);
  const sets = ['train', 'validation', 'test'].map(k => new Set(split[k].map(d => d.meaningId)));
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) assert.equal([...sets[i]].some(id => sets[j].has(id)), false);
  assert.equal([...split.train, ...split.validation, ...split.test].flatMap(d => d.records).length, 61);

  const trained = trainImagePersonalizer(imageChoiceHistory(), null);
  assert.equal(trained.accepted, true, JSON.stringify({ reason: trained.reason, before: trained.before?.loss, after: trained.after?.loss }));
  assert.ok(trained.after.loss < trained.baseline.loss && trained.lowerBound > 0);
  const head = trained.model;
  assert.ok(personalizerScore(head, encFeat(0), encodeMeaning(basis(0))) > personalizerScore(head, encFeat(1), encodeMeaning(basis(0))));
  assert.ok(personalizerScore(head, encFeat(1), encodeMeaning(basis(1))) > personalizerScore(head, encFeat(0), encodeMeaning(basis(1))));
  assert.equal(head.trainingDecisionIds.some(id => head.testDecisionIds.includes(id)), false);
  assert.ok(head.weights.some(w => w !== 0));
  const rankItems = [1, 0].map(axis => ({ candidate: { id: axis }, vector: basis(axis), meaningFeatures: encodeMeaning(basis(0)), semantic: { selected: 0.4, margin: 0.1, unwanted: 0.05, score: 0.4475 } }));
  assert.equal(rankEmbeddedImages(rankItems, null)[0].candidate.id, 1);
  assert.equal(rankEmbeddedImages(rankItems, head)[0].candidate.id, 0);

  assert.equal(trainImagePersonalizer(imageChoiceHistory(12)).accepted, false);
  const row = imageChoiceHistory(1)[0];
  assert.equal(activeImageExamples([{ ...row, preprocessing: 'legacy' }]).length, 0);
  assert.equal(activeImageExamples([{ ...row, meaningFeatures: 'invalid' }]).length, 0);
  const corrected = { ...row, id: 'correction', features: row.preferredFeatures, preferredFeatures: row.features, updatedAt: '2027-01-01T00:00:00Z' };
  assert.deepEqual(activeImageExamples([row, corrected]).map(r => r.id), ['correction']);
  const base = createPersonalizer(), cleanSplit = splitImageDecisions(imageChoiceHistory());
  assert.equal(imageModelAcceptance(base, null, cleanSplit.test).accepted, false);
  base.trainingDecisionIds = cleanSplit.test.map(d => d.id);
  assert.equal(trainImagePersonalizer(imageChoiceHistory(), base).accepted, false);

  const init = { ...createPersonalizer(), pretrained: true };
  const outOnly = trainImagePersonalizer(imageChoiceHistory(), null, { epochs: 200, initialization: init, outputOnly: true, returnCandidate: true });
  const outModel = outOnly.model || outOnly.candidate;
  assert.deepEqual(outModel.weights.slice(0, -17), init.weights.slice(0, -17));
  assert.ok(outModel.weights.slice(-17).some(w => w !== 0));

  const incumbent = createPersonalizer();
  for (const key of ['validationDecisionIds', 'testDecisionIds']) {
    incumbent[key] = [cleanSplit.test[0].id];
    const r = trainImagePersonalizer(imageChoiceHistory(), incumbent);
    assert.equal(r.accepted, false); assert.match(r.reason, /unseen/); delete incumbent[key];
  }

  const uncapped = createPersonalizer(); uncapped.weights.fill(0);
  uncapped.weights[CLIP_DIMENSION * 2] = 1; uncapped.weights[PERSONALIZER_INPUTS * 32 + 32] = 1; uncapped.weights[PERSONALIZER_INPUTS * 32 + 32 + 32 * 16 + 16] = -3;
  const uncappedItems = [0.7, 0.4].map((selected, id) => ({ candidate: { id }, vector: basis(id), meaningFeatures: encodeMeaning(basis(2)), semantic: { selected, margin: 0, unwanted: 0, contrast: null, score: selected } }));
  assert.equal(rankEmbeddedImages(uncappedItems, null)[0].candidate.id, 0);
  assert.equal(rankEmbeddedImages(uncappedItems, uncapped)[0].candidate.id, 1);
});

test('fitting diagnostics verify memorization, retired version rejection, norm clipping, finite-difference gradients, and scorer parity', () => {
  const history = imageChoiceHistory(4), decisions = imageDecisions(history), initial = createPersonalizer(), before = Float32Array.from(initial.weights), seen = [];
  const res = fitImagePersonalizer(initial, decisions, decisions, { epochs: 60, batchSize: 4, regularization: 0, patience: Infinity, maxMilliseconds: 10000, observeEpoch: (_m, r) => seen.push(r.epoch) });
  assert.deepEqual(initial.weights, before);
  assert.equal(evaluatePersonalizer(res.model, decisions).accuracy, 1);
  assert.ok(evaluatePersonalizer(res.model, decisions).loss < 0.6);
  assert.deepEqual([res.epochsRun, seen.length, trainImagePersonalizer(history).accepted], [60, 61, false]);

  const retired = { ...createPersonalizer(), version: LEGACY_PERSONALIZER_VERSION };
  assert.deepEqual([validPersonalizer(retired), isCurrentPersonalizer(retired)], [false, false]);
  assert.throws(() => fitImagePersonalizer(retired, decisions, decisions), /current model/);

  const clipDecisions = imageDecisions(imageChoiceHistory(17)), epochs = [];
  const clipped = fitImagePersonalizer(createPersonalizer(), clipDecisions, clipDecisions, { epochs: 1, batchSize: 8, regularization: 0, maximumGradientNorm: 1e-6, checkpoint: 'last', observeEpoch: (_m, r) => epochs.push(r) });
  assert.equal(clipped.steps, 2);
  assert.ok(clipped.maximumObservedGradientNorm > 1e-6 && clipped.clippedSteps > 0 && epochs.at(-1).clippedSteps > 0);
  assert.ok(clipped.model.weights.every(Number.isFinite));

  const row = imageChoiceHistory(1)[0];
  const free = createPersonalizer(); free.weights.fill(0); free.weights[free.weights.length - 1] = 20;
  assert.equal(personalizerScore(free, row.features, row.meaningFeatures), 20);

  const gradModel = createPersonalizer(), eps = 1e-3;
  for (let i = gradModel.weights.length - 17; i < gradModel.weights.length; i++) gradModel.weights[i] = 0.05 * Math.sin(i);
  const { gradient } = personalizerLossAndGradient(gradModel, decisions, 0);
  for (const idx of [0, 32, gradModel.weights.length - 20, gradModel.weights.length - 2, gradModel.weights.length - 1]) {
    const plus = Float32Array.from(gradModel.weights), minus = Float32Array.from(gradModel.weights);
    plus[idx] += eps; minus[idx] -= eps;
    const numeric = (personalizerLossAndGradient({ ...gradModel, weights: plus }, decisions, 0).loss - personalizerLossAndGradient({ ...gradModel, weights: minus }, decisions, 0).loss) / (2 * eps);
    assert.ok(Math.abs(gradient[idx] - numeric) < 1e-3);
  }
  for (const cand of [gradModel, null, { ...gradModel, encoder: 'old-encoder' }]) {
    assert.equal(createPersonalizerScorer(cand)(row.features, row.meaningFeatures), personalizerScore(cand, row.features, row.meaningFeatures));
  }
});

test('background personalizer training promotes accepted candidates and guards against staleness, cancellation, and retired weights', async t => {
  const metric = acc => ({ rows: acc.map(accuracy => ({ accuracy, rejectedAboveThreshold: 0 })) });
  const before = metric([1, 0.25]), after = metric([0.75, 0.75]);
  assert.equal(imageRankingAcceptance({ before, baseline: before, after }).accepted, false);
  assert.equal(imageRankingAcceptance({ before, baseline: before, after: before }).accepted, true);
  assert.equal(imageRankingAcceptance({}).accepted, false);

  class BrowserWorker {
    constructor(url) {
      this.worker = new NodeWorker(`const { parentPort } = require('node:worker_threads'); globalThis.self = { postMessage: d => parentPort.postMessage(d) }; import(${JSON.stringify(url.href)}).then(() => parentPort.on('message', d => self.onmessage({ data: d })));`, { eval: true });
      this.worker.on('message', data => this.onmessage?.({ data }));
      this.worker.on('error', err => this.onerror?.(err));
    }
    postMessage(data) { this.worker.postMessage(data); }
    terminate() { return this.worker.terminate(); }
  }
  withGlobals(t, { Worker: BrowserWorker });
  const p1 = await historyStore(), tr1 = new ImagePersonalizerTraining(p1, { pretrained: noPretrained });
  t.after(() => tr1.stop());
  const op1 = tr1.train();
  assert.equal((await p1.imageHistory.model()) ?? null, null);
  const res1 = await op1;
  assert.equal(res1.accepted, true, res1.reason);
  assert.equal((await tr1.current()).revision, 1);

  let deferred;
  withGlobals(t, { Worker: class { constructor() { deferred = this; } postMessage() {} terminate() { this.terminated = true; } } });
  const p2 = await historyStore(), tr2 = new ImagePersonalizerTraining(p2, { pretrained: noPretrained });
  t.after(() => tr2.stop());
  const op2 = tr2.train();
  while (!deferred) await new Promise(setImmediate);
  const row = imageChoiceHistory(1)[0];
  await p2.imageHistory.append({ ...row, id: 'new-choice', key: 'new-pair', decisionId: 'new-choice', updatedAt: '2027-01-01T00:00:00Z' });
  deferred.onmessage({ data: { result: { accepted: true, model: createPersonalizer() } } });
  const res2 = await op2;
  assert.equal(res2.accepted, false); assert.match(res2.reason, /changed during training/);
  assert.equal((await p2.imageHistory.model()) ?? null, null);

  deferred = null;
  const p3 = await historyStore(), tr3 = new ImagePersonalizerTraining(p3, { pretrained: noPretrained });
  const op3 = tr3.train();
  while (!deferred) await new Promise(setImmediate);
  tr3.stop();
  assert.deepEqual([(await op3).accepted, deferred.terminated, (await p3.imageHistory.model()) ?? null], [false, true, null]);

  const old = { ...createPersonalizer(), version: LEGACY_PERSONALIZER_VERSION, role: 'preference' }, records = imageChoiceHistory();
  const retiredStore = { imageHistory: { ready: Promise.resolve(), resetAt: '', model: async () => old }, getImageEvents: async () => records };
  const tr4 = new ImagePersonalizerTraining(retiredStore, { pretrained: noPretrained });
  t.after(() => tr4.stop());
  assert.deepEqual([await tr4.personal(), await tr4.current(), await retiredStore.imageHistory.model(), (await retiredStore.getImageEvents()).length], [null, null, old, records.length]);

  withGlobals(t, { Worker: class { constructor() { assert.fail('Training has already been stopped'); } } });
  const p5 = await historyStore(), tr5 = new ImagePersonalizerTraining(p5, { pretrained: noPretrained });
  p5.imageHistory.readState = async () => { tr5.stop(); return null; };
  assert.match((await tr5.train()).reason, /cancelled/);
  assert.equal(tr5.worker, null);
});

test('semantic vs personal training separation, frozen curated partitions, and production initializer wiring', async t => {
  const personal = imageChoiceHistory();
  const semanticRecs = personal.map(r => ({ ...r, id: `semantic-${r.id}`, key: `semantic-${r.key}`, decisionId: `semantic-${r.decisionId}`, task: 'semantic' }));
  assert.equal(trainImagePersonalizer(semanticRecs).decisions, 0);
  assert.equal(trainImagePersonalizer(personal, null, { task: 'semantic' }).decisions, 0);
  const semRes = trainImagePersonalizer([...personal, ...semanticRecs], null, { task: 'semantic', epochs: 8, returnCandidate: true });
  const semModel = semRes.model || semRes.candidate;
  assert.deepEqual([semRes.decisions, semRes.task, semModel.role, semModel.semanticBase], [60, 'semantic', 'semantic', undefined]);
  assert.equal(trainImagePersonalizer(personal, semModel).accepted, false);

  const seed = semanticSeed(), prefInit = createPreferencePersonalizer(seed), row = personal[0];
  assert.deepEqual([isValidatedSemanticModel(seed), prefInit.role], [true, 'preference']);
  assert.deepEqual(prefInit.weights, seed.weights);
  assert.equal(personalizerScore(prefInit, row.features, row.meaningFeatures), personalizerScore(seed, row.features, row.meaningFeatures));
  assert.notEqual(personalizerScore(seed, row.features, row.meaningFeatures), personalizerScore(null, row.features, row.meaningFeatures));
  const boosted = { ...prefInit, weights: Float32Array.from(prefInit.weights) }; boosted.weights[boosted.weights.length - 1] = 100;
  assert.ok(personalizerScore(boosted, row.features, row.meaningFeatures) - personalizerScore(seed, row.features, row.meaningFeatures) > 40);

  const before = Float32Array.from(seed.weights);
  const fitted = trainImagePersonalizer(personal, null, { initialization: prefInit, epochs: 200, outputOnly: true, returnCandidate: true });
  const fittedModel = fitted.model || fitted.candidate;
  assert.deepEqual(seed.weights, before); assert.deepEqual(fittedModel.semanticBase.weights, before);
  assert.deepEqual(fittedModel.weights.slice(0, -17), prefInit.weights.slice(0, -17));
  assert.ok([...fittedModel.weights.slice(-17)].some(w => w !== 0));
  assert.deepEqual([fittedModel.role, fittedModel.semanticBase.role], ['preference', 'semantic']);

  const acc = imageModelAcceptance(prefInit, null, splitImageDecisions(personal).test);
  assert.deepEqual([acc.accepted, acc.before.loss === acc.after.loss, acc.semanticBaseline.loss === acc.after.loss], [false, true, true]);

  let captured;
  withGlobals(t, { Worker: class { postMessage(d) { captured = d; queueMicrotask(() => this.onmessage({ data: { result: { accepted: false, reason: 'Controlled rejection.' } } })); } terminate() {} } });
  const rejected = semanticSeed(); rejected.genericValidation.accepted = false;
  const trRej = new ImagePersonalizerTraining(memStore(), { pretrained: async () => ({ getPretrainedImageModel: () => rejected, getImagePersonalizerInitialization: () => assert.fail('Rejected init must not be requested') }) });
  t.after(() => trRej.stop());
  assert.deepEqual([await trRej.current(), createPreferencePersonalizer(rejected)], [null, null]);
  await trRej.train();
  assert.deepEqual([captured.model, captured.initialization, captured.options.task], [null, null, 'preference']);

  const store = memStore(), trProd = new ImagePersonalizerTraining(store, { pretrained: async () => ({ getPretrainedImageModel: () => seed }) });
  t.after(() => trProd.stop());
  assert.equal(await trProd.current(), seed);
  await trProd.train({ task: 'semantic' });
  assert.deepEqual([captured.model, captured.options.task, captured.options.maxMilliseconds, captured.initialization.role], [null, 'preference', MOBILE_IMAGE_TRAINING_BUDGET_MS, 'preference']);
  for (const [k, v] of Object.entries(IMAGE_TRAINING_RECIPE)) if (k !== 'maxMilliseconds') assert.deepEqual(captured.options[k], v);
  assert.deepEqual(captured.initialization.semanticBase.weights, seed.weights);
  assert.deepEqual([await store.imageHistory.model(), await trProd.current()], [null, seed]);

  const semRecords = personal.map(r => ({ ...r, task: 'semantic' })), origSplit = splitImageDecisions(semRecords);
  const removed = new Set([origSplit.train[0].id, origSplit.train[1].id, origSplit.train[2].id]);
  const retained = semRecords.filter(r => !removed.has(r.decisionId));
  const ids = Object.fromEntries(['train', 'validation', 'test'].map(k => [k, origSplit[k].map(d => d.id).filter(id => !removed.has(id))]));
  const part = semanticDatasetPartitions(retained, ids);
  assert.deepEqual([part.explicit, part.decisions], [true, 57]);
  for (const k of ['train', 'validation', 'test']) assert.deepEqual(part[k].map(d => d.id), ids[k]);
  assert.notDeepEqual(splitImageDecisions(retained).train.map(d => d.id), ids.train);
  const partFit = trainImagePersonalizer(retained, null, { task: 'semantic', datasetPartitions: ids, epochs: 1, returnCandidate: true });
  assert.deepEqual([partFit.decisions, (partFit.model || partFit.candidate).role], [57, 'semantic']);

  const fullIds = Object.fromEntries(['train', 'validation', 'test'].map(k => [k, origSplit[k].map(d => d.id)]));
  const mutate = fn => { const c = structuredClone(fullIds); fn(c); return c; };
  assert.throws(() => semanticDatasetPartitions(semRecords, mutate(c => c.train.pop())), /missing active/);
  assert.throws(() => semanticDatasetPartitions(semRecords, mutate(c => c.test.push('unknown'))), /Unknown/);
  assert.throws(() => semanticDatasetPartitions(semRecords, mutate(c => c.test.push(c.train[0]))), /Duplicate/);
  assert.throws(() => semanticDatasetPartitions(semRecords, mutate(c => c.train.push(c.train[0]))), /Duplicate/);
  assert.throws(() => semanticDatasetPartitions(semRecords.map(r => (r.decisionId === fullIds.test[0] ? { ...r, meaningId: semRecords[0].meaningId } : r)), fullIds), /meaning crosses/);
  assert.throws(() => semanticDatasetPartitions(personal, fullIds), /semantic training records only/);
  assert.throws(() => trainImagePersonalizer(personal, null, { datasetPartitions: fullIds }), /only for semantic/);
});

test('legacy logistic preference model: replay batching, pairwise learning, Drive merge, validation, and bounded ranking', () => {
  const model = fitPreferences(initialPrefs);
  assert.ok(model.deltaL2 > 0 && model.changedParameters > 0 && model.beforeFingerprint !== model.fingerprint);
  assert.ok(preferenceProbability(model, prefVec(0)) > preferenceProbability(model, prefVec(1)));
  assert.equal(model.revision, 1);
  assert.deepEqual(initialPrefs.map(i => i.features), initialPrefs.map(i => encodeFeatures(decodeFeatures(i.features))));

  const balanced = fitPreferences(Array.from({ length: 52 }, (_, i) => prefRec(`clear-${i}`, i < 48 ? 1 : 0)));
  const pref0 = preferenceProbability(balanced, prefVec(0)), pref1 = preferenceProbability(balanced, prefVec(1));
  assert.ok(pref0 > pref1 && pref0 > 0.6 && pref0 < 0.9);
  const items = [
    { candidate: { url: 'https://example.test/clear.jpg' }, vector: basis(0), semantic: { selected: 0.43, contrast: 0.3, margin: 0.13, unwanted: 0.05, score: 0.4955 } },
    { candidate: { url: 'https://example.test/weak.jpg' }, vector: basis(1), semantic: { selected: 0.31, contrast: 0.3, margin: 0.01, unwanted: 0.05, score: 0.3035 } },
  ];
  const ranked = rankEmbeddedImages(items, balanced).map(i => ({ ...i.candidate, ml: { model: CLIP_TAG, sense: 'exact meaning', ...i.semantic, preference: i.probability, score: i.score, trainedLabels: balanced.trainedLabels, trainedPositiveLabels: balanced.trainedPositiveLabels, trainedNegativeLabels: balanced.trainedNegativeLabels } }));
  assert.equal(ranked[0].url, items[0].candidate.url); assert.ok(ranked[0].ml.preference < 0.9);
  assert.equal(canAutoSelectImage(ranked), true);
  assert.equal(canAutoSelectImage([{ ...ranked[0], ml: { ...ranked[0].ml, margin: 0 } }, ranked[1]]), false);

  let data = { records: initialPrefs }, cur = updatePreferenceModel(data).model;
  const firstFp = cur.fingerprint;
  for (let i = 8; i < 12; i++) {
    data = mergeImageLearning(data, { records: [prefRec(String(i), i % 2, i % 2 ? 2 : 3)] });
    const next = updatePreferenceModel(data, cur);
    if (i < 11) assert.deepEqual([next.trained, next.model.fingerprint, next.model.revision, next.queued], [false, firstFp, 1, i - 7]);
    else { assert.equal(next.trained, true); assert.equal(next.model.revision, 2); assert.ok(next.model.deltaL2 > 0 && next.model.fingerprint !== firstFp); }
    cur = next.model;
  }

  const dedup = mergeImageLearning({ records: initialPrefs }, { records: initialPrefs });
  assert.equal(dedup.records.length, 8);
  const first = updatePreferenceModel(dedup).model, dup = updatePreferenceModel(dedup, first);
  assert.deepEqual([dup.trained, dup.queued, dup.model.revision, dup.model.fingerprint], [false, 0, 1, first.fingerprint]);
  assert.deepEqual([fitPreferences(initialPrefs.slice(0, 7)), fitPreferences(initialPrefs.map(i => ({ ...i, label: 1 }))), fitPreferences(initialPrefs.map((x, i) => ({ ...x, label: Number(i !== 0) })))], [null, null, null]);

  const pairs = Array.from({ length: 6 }, (_, i) => ({ ...prefRec(`pair-${i}`, 0), model: COMPARISON_RECORD_MODEL, kind: 'comparison', preferredFeatures: encodeFeatures(prefVec(0)) }));
  const pairModel = fitPreferences([prefRec('chosen-a', 1), prefRec('chosen-b', 1), ...pairs]);
  assert.ok(pairModel && pairModel.deltaL2 > 0 && preferenceProbability(pairModel, prefVec(0)) > preferenceProbability(pairModel, prefVec(1)));
  assert.deepEqual([pairModel.trainedComparisons, pairModel.trainedNegativeLabels, pairModel.weights.at(-1)], [6, 0, 0]);
  const mergedPairs = mergeImageLearning({ records: pairs }).records;
  assert.equal(mergedPairs.length, 6);
  assert.ok(mergedPairs.every(i => i.kind === 'comparison' && i.preferredFeatures === pairs[0].preferredFeatures && i.model !== CLIP_TAG));

  const pair = { ...prefRec('pair', 0), model: COMPARISON_RECORD_MODEL, kind: 'comparison', preferredFeatures: encodeFeatures(prefVec(0)) };
  assert.equal(mergeImageLearning({ records: [{ ...pair, preferredFeatures: 'invalid' }, { ...pair, id: 'bad-label', label: 1 }] }).records.length, 0);
  const pData = { records: [...initialPrefs, pair] }, pModel = updatePreferenceModel(pData).model;
  const pNext = updatePreferenceModel(mergeImageLearning(pData, { records: [{ ...pair, preferredFeatures: encodeFeatures(prefVec(3)), updatedAt: '2026-10-22T11:00:00.000Z' }] }), pModel);
  assert.equal(pNext.trained, true); assert.notEqual(pNext.model.fingerprint, pModel.fingerprint);

  const corrected = mergeImageLearning({ records: initialPrefs }, { records: [prefRec('0', 1, 4, '2026-10-22T11:00:00.000Z')] });
  assert.deepEqual([corrected.records.length, corrected.records.find(i => i.id === '0').label], [8, 1]);
  const corrRes = updatePreferenceModel(corrected, first);
  assert.ok(corrRes.trained && corrRes.model.deltaL2 > 0);

  assert.equal(mergeDriveSettings({ imageLearning: { records: [prefRec('a', 1)] } }, { imageLearning: { records: [prefRec('b', 0)] } }).imageLearning.records.length, 2);
  const a = { records: [prefRec('a', 1)] }, b = { records: [prefRec('a', 0)] }, reset = { resetAt: '2026-10-22T12:00:00.000Z', records: [] };
  assert.deepEqual(mergeImageLearning(a, b), mergeImageLearning(b, a));
  assert.deepEqual([mergeImageLearning(a, reset).records.length, mergeImageLearning(reset, a).records.length, updatePreferenceModel(reset, first).model], [0, 0, null]);

  assert.deepEqual(mergeDriveSettings({ imageLearning: null }, { imageLearning: null }).imageLearning, { version: 1, resetAt: '', records: [] });
  const valid = prefRec('valid', 1);
  assert.deepEqual(mergeImageLearning({ records: [valid, { ...valid, id: 'wrong', model: 'other' }, { ...valid, id: 'bad', features: 'x' }, { ...valid, id: 'label', label: -1 }] }).records, [valid]);
  const capped = mergeImageLearning({ records: Array.from({ length: 400 }, (_, i) => prefRec(String(i), i % 2)) });
  assert.deepEqual([capped.records.length, fitPreferences(capped.records).trainedLabels], [400, MAX_LABELS]);
  assert.throws(() => normalizedVector([NaN]), /Invalid/);
  assert.throws(() => normalizedVector(Array(CLIP_DIMENSION).fill(0)), /Empty/);

  const cat = basis(0), ship = basis(1), doc = basis(2);
  const correct = semanticScores(cat, [cat, ship, doc], 0, 1), wrong = semanticScores(ship, [cat, ship, doc], 0, 1);
  assert.ok(correct.margin > 0 && wrong.margin < 0);
  const strong = { model: CLIP_TAG, trainedLabels: 64, weights: Array(PREFERENCE_DIMENSION + 1).fill(0) }; strong.weights[1] = 100;
  const senseRanked = rankEmbeddedImages([{ candidate: { id: 'wrong' }, vector: ship, semantic: wrong }, { candidate: { id: 'correct' }, vector: cat, semantic: correct }], strong);
  assert.equal(senseRanked[0].candidate.id, 'correct');
  assert.ok(senseRanked.every(i => Math.abs(i.score - i.semantic.score) <= 0.060001));
  assert.ok(senseRanked.find(i => i.candidate.id === 'wrong').score <= wrong.score);
  assert.ok(rankEmbeddedImages([{ vector: ship, semantic: correct }], { ...strong, trainedLabels: 8 })[0].score - correct.score <= 0.007501);

  const dupSem = { selected: 0.4, margin: 0, unwanted: 0, score: 0.4 };
  const deduped = rankEmbeddedImages([{ candidate: { id: 'a' }, vector: basis(0), semantic: dupSem }, { candidate: { id: 'copy' }, vector: basis(0), semantic: dupSem }, { candidate: { id: 'b' }, vector: basis(1), semantic: dupSem }]);
  assert.deepEqual(new Set(deduped.map(i => i.candidate.id)), new Set(['a', 'b']));
});

test('learned invariant and equivalence heads, feedback evidence normalization, target-gated cosine, and top-1 guard', () => {
  assert.equal(getPretrainedInvariantHead(), null);
  const ev = { encoder: CLIP_TAG, full: basis(0), crop: basis(1), meaning: basis(1), scene: basis(1), contrast: basis(0), unwanted: basis(2) };
  const invFeat = invariantFeatures(ev), blend = normalizedVector(basis(0).map((v, i) => 0.55 * v + 0.45 * basis(1)[i]));
  assert.equal(invFeat.length, 12);
  assert.deepEqual([invFeat.slice(0, 2), invFeat.slice(3, 5), invFeat[6], invFeat[7], invFeat[9], invFeat[11]], [[0, 1], [0, 1], 1, 1, 1, 0]);
  assert.ok(Math.abs(invFeat[8] - (blend[1] - blend[0])) < 1e-12);

  const rows = [0, 1, 2, 3].map(i => ({ label: i % 2, rankingEvidence: ev }));
  const plain = fitInvariantHead(rows);
  assert.equal(validInvariantHead(plain), true); assert.ok(plain.uBg.every(x => x === 0));
  rows[0].feedbackReason = 'background'; rows[2].feedbackReason = 'background';
  const head = fitInvariantHead(rows);
  assert.equal(head.foregroundCount, 2);
  assert.ok(Math.abs(cosine(head.uBg, normalizedVector(ev.full.map((v, i) => v - ev.crop[i]))) - 1) < 1e-12);
  assert.ok(head.fisherDiag.every(v => v >= 0.75 && v <= 1.35));
  assert.ok(Math.abs(cosine(cleanInvariantVector(ev.full, head, 0.22), head.uBg)) < Math.abs(cosine(ev.full, head.uBg)));
  assert.equal(fitInvariantHead(rows.map(r => (r.label ? r : { ...r, kind: 'comparison' }))), null);

  const pair = same => ({ encoder: CLIP_TAG, definitionA: 'A person running quickly.', definitionB: same ? 'A person running fast.' : 'A person standing still.', rawA: basis(0), rawB: basis(same ? 0 : 1), cleanA: basis(0), cleanB: basis(same ? 0 : 1), contextA: basis(0), contextB: basis(same ? 0 : 1) });
  const eqHead = fitEquivalenceHead([true, true, false, false].map(same => ({ label: Number(same), evidence: pair(same) })));
  assert.deepEqual([validEquivalenceHead(eqHead), eqHead.wProd.length, eqHead.wDiff.length, equivalenceFeatures(pair(true), eqHead).length], [true, CLIP_DIMENSION, CLIP_DIMENSION, 11]);
  assert.ok(equivalenceProbability(eqHead, pair(true)) > equivalenceProbability(eqHead, pair(false)));
  const e = pair(false), swapped = { ...e, definitionA: e.definitionB, definitionB: e.definitionA, rawA: e.rawB, rawB: e.rawA, cleanA: e.cleanB, cleanB: e.cleanA, contextA: e.contextB, contextB: e.contextA };
  assert.equal(equivalenceProbability(eqHead, e), equivalenceProbability(eqHead, swapped));
  assert.equal(validEquivalenceHead({ ...eqHead, encoder: 'retired' }), false);

  const norm = normalizeImageEvent({ id: 'pixels', encoder: CLIP_TAG, label: 0, updatedAt: '2026-11-03T20:00:00Z', features: encodeMeaning(basis(0)), meaningFeatures: encodeMeaning(basis(1)), preprocessing: IMAGE_PREPROCESSING, rankingEvidence: ev, feedbackReason: 'background' });
  assert.deepEqual(norm.rankingEvidence, ev); assert.equal(norm.feedbackReason, 'background');
  assert.equal(normalizeImageEvent({ ...norm, label: 1 }).feedbackReason, undefined);

  const v = normalizedVector(Array.from({ length: CLIP_DIMENSION }, (_, i) => Math.sin(i * 1.3) - 0.3));
  assert.ok(Math.abs(targetGatedCosine(v, v) - 1) < 1e-12 && Math.abs(targetGatedCosine(v, v.map(x => -x)) + 1) < 1e-12);
  assert.ok(Math.abs(targetGatedCosine(normalizedVector(v.map((x, i) => x + 0.02 * Math.cos(i))), v)) <= 1);

  const wRows = Array.from({ length: 40 }, (_, i) => [0, 1].map(label => ({ word: `word-${i}`, label }))).flat();
  let training;
  const val = validateLearnedHead(wRows, { group: r => r.word, rankingGroup: r => r.word, fit: input => { training = input; return {}; }, baseline: r => (r.label ? 0.99 : 0.98), score: (_h, r) => (r.label ? 0.4 : 0.45) });
  assert.equal(val.accepted, false); assert.match(val.reason, /first-choice/);
  assert.ok(val.after < val.before && val.afterTop1 === 0 && val.beforeTop1 >= 2);
  const trainWords = new Set(training.map(r => r.word));
  assert.ok(wRows.some(r => !trainWords.has(r.word)));
});
