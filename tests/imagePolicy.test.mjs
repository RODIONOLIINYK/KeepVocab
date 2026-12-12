import test from 'node:test';
import assert from 'node:assert/strict';
import { IMAGE_SEMANTIC_FILTER, passesImageSemanticGate, canAutoSelectImage, isUncertainImageMatch, imageChoiceLabels, imageReplacementLabels, imageCandidateBudgets, imageEvaluationCandidates } from '../js/services/imagePolicy.js';
import { CLIP_TAG, CLIP_DIMENSION } from '../js/ml/clipConfig.js';
import { PERSONALIZER_INPUTS, createPersonalizer, encodeMeaning } from '../js/services/imagePersonalizer.js';
import { rankEmbeddedImages } from '../js/services/imageLearning.js';
import { getImageProviderSettings, findRelevantImages } from '../js/services/imageSearch.js';
import { MemoryStorage } from '../js/services/driveSync.js';

const vector = axis => Array.from({ length: CLIP_DIMENSION }, (_, i) => Number(i === axis));
const candidates = (patch = {}) => {
  const ml = { model: CLIP_TAG, sense: 'river bank', selected: 0.4, contrast: 0.2, margin: 0.2, unwanted: 0.05, preference: 0.68, score: 0.5, ...patch };
  return [{ url: 'https://example.test/a.jpg', ml }, { url: 'https://example.test/b.jpg', ml: { ...ml, score: 0.4 } }];
};

test('semantic cutoff is inclusive, selected must exceed unwanted, and missing scores fail', () => {
  assert.deepEqual(IMAGE_SEMANTIC_FILTER, { minimumSimilarity: 0.06327517532812867, closeContrastMargin: 0.02, candidatePoolSize: 9 });
  const cutoff = IMAGE_SEMANTIC_FILTER.minimumSimilarity;
  for (const [row, expected] of [
    [{ selected: cutoff, unwanted: cutoff - 1e-8 }, true],
    [{ selected: cutoff - 1e-8, unwanted: 0 }, false],
    [{ selected: 0.08, unwanted: 0.02 }, true],
    [{ selected: 0.25, unwanted: 0.24, margin: 0.02 }, true],
    [{ selected: cutoff, unwanted: cutoff }, false],
    [{ selected: 0.22, unwanted: 0.25 }, false],
    [{ selected: 0.24, unwanted: 0.1, margin: -0.01 }, false],
    [{ selected: NaN, unwanted: 0 }, false],
    [{ selected: 0.9 }, false],
    [null, false],
  ]) assert.equal(passesImageSemanticGate(row), expected);
});

test('personal taste cannot resurrect failed semantic matches or unwanted rejections', () => {
  const model = createPersonalizer(); model.weights.fill(0);
  model.weights[0] = 10; model.weights[PERSONALIZER_INPUTS * 32] = 1; model.weights[PERSONALIZER_INPUTS * 32 + 32 + 32 * 16] = 10;
  const items = [0.05, 0.21, 0.24].map((selected, i) => ({
    candidate: { id: i }, vector: vector(i), meaningFeatures: encodeMeaning(vector(3)),
    semantic: { selected, margin: 0, unwanted: i === 2 ? 0.25 : 0, contrast: null, score: selected },
  }));
  assert.equal(rankEmbeddedImages(items, model)[0].candidate.id, 0);
  assert.deepEqual(rankEmbeddedImages(items, model, { semanticFilter: true }).map(r => r.candidate.id), [1]);
  assert.deepEqual(rankEmbeddedImages([items[0], items[2]], model, { semanticFilter: true }), []);
});

test('fresh app defaults to public catalogs while full configured Pexels pool avoids unrelated requests', async () => {
  const storage = new MemoryStorage();
  assert.equal(getImageProviderSettings(storage).provider, 'openverse');
  storage.setItem('keepvocab_image_provider_v1', JSON.stringify({ provider: 'pexels', pexelsApiKey: 'synthetic-test-key' }));
  assert.equal(getImageProviderSettings(storage).provider, 'pexels');

  const calls = [];
  const results = await findRelevantImages({ word: 'fox', partOfSpeech: 'noun', definition: 'A fox running on grass.' }, {
    provider: 'pexels', pexelsApiKey: 'synthetic-test-key', storage: new MemoryStorage(), aiScenes: false,
    onlyExtraQueries: true, extraQueries: ['semantic gate pool fox running'], validateImages: false, limit: 6,
    fetchImpl: async url => {
      calls.push(new URL(url).hostname);
      return { ok: true, json: async () => ({ photos: Array.from({ length: 40 }, (_, i) => ({ id: 99000 + i, url: `https://www.pexels.com/photo/${99000 + i}/`, alt: `Fox running semantic-gate-pool ${i}`, src: { medium: `https://images.pexels.com/photos/${99000 + i}/image.jpeg` } })) }) };
    },
  });
  assert.equal(results.length, 3);
  assert.deepEqual(calls, ['api.pexels.com']);
});

test('all-failed fallback returns top nine final scores; neutral taste never causes uncertainty; dictionary vs explicit contrast', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ candidate: { id: i }, vector: vector(i), semantic: { selected: 0.1, unwanted: 0.2, margin: 0, contrast: null, score: 100 - i, cosine: (11 - i) / 20 } }));
  const ranked = rankEmbeddedImages([...items].reverse(), null, { semanticFilter: true, fallbackLimit: 9 });
  assert.deepEqual(ranked.map(r => r.candidate.id), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(ranked.every(r => r.belowThreshold && r.score === r.semantic.score));
  const passing = { candidate: { id: 'passes' }, vector: vector(20), semantic: { selected: 0.3, unwanted: 0.1, margin: 0.1, contrast: 0.2, score: 0.3, cosine: 0.3 } };
  assert.deepEqual(rankEmbeddedImages([...items, passing], null, { semanticFilter: true, fallbackLimit: 9 }).map(r => r.candidate.id), ['passes']);

  const strong = { selected: 0.4, unwanted: 0.06, margin: 0, contrast: null, score: 0.385, cosine: 0.4 };
  const [clear] = rankEmbeddedImages([{ candidate: { id: 'clear' }, vector: vector(0), semantic: strong }], null, { semanticFilter: true });
  assert.equal(clear.probability, 0.5); assert.equal(clear.uncertain, false);
  const [ambiguous] = rankEmbeddedImages([{ candidate: { id: 'clear' }, vector: vector(0), semantic: { ...strong, contrast: 0.39, margin: 0.01 } }], null, { semanticFilter: true });
  assert.equal(ambiguous.uncertain, true);

  // Exact compact-model outputs for Red_Apple.jpg (SHA256: 60baaee8...36ce).
  const apple = { selected: 0.1558776236227925, unwanted: 0.07008713958042258, margin: 0, contrast: null, cropProminence: -0.00008629798915851805, score: 0.13835583872768686, cosine: 0.1558905683211663 };
  assert.equal(passesImageSemanticGate(apple), true);
  const [rankedApple] = rankEmbeddedImages([{ candidate: { id: 'verified-red-apple' }, vector: vector(0), semantic: apple }], null, { semanticFilter: true, fallbackLimit: 9 });
  assert.equal(rankedApple.uncertain, false); assert.ok(!rankedApple.belowThreshold);
  assert.equal(passesImageSemanticGate({ selected: 0.10761977960923627, unwanted: 0.05871344923801159, margin: 0, contrast: null }), true);

  const dictContrast = { selected: 0.15467521060546122, unwanted: 0.0704723497034622, contrast: 0.1613399211306754, margin: -0.006664710525214168, score: 0.133, cosine: 0.15577300200786295, contrastSource: 'dictionary' };
  const [rankedDict] = rankEmbeddedImages([{ candidate: { id: 'apple-metaphor' }, vector: vector(0), semantic: dictContrast }], null, { semanticFilter: true, fallbackLimit: 9 });
  assert.equal(rankedDict.belowThreshold, undefined); assert.equal(rankedDict.uncertain, false);
  assert.equal(passesImageSemanticGate({ ...dictContrast, contrastSource: 'explicit' }), false);
  assert.equal(passesImageSemanticGate({ ...dictContrast, selected: 0.08, unwanted: 0.02 }), true);
  assert.equal(passesImageSemanticGate({ ...dictContrast, selected: 0.06, unwanted: 0.02 }), false);
});

test('auto-selection requires clear unambiguous scores across all alternatives and rejects below-threshold or weak candidates', () => {
  assert.equal(canAutoSelectImage(candidates({ trainedLabels: 0, preference: 0.5 })), true);
  assert.equal(canAutoSelectImage(candidates({ trainedLabels: 40, trainedComparisons: 36, trainedPositiveLabels: 4, trainedNegativeLabels: 0 })), true);
  for (const preference of [undefined, 0.2, 0.68, 0.9]) assert.equal(canAutoSelectImage(candidates({ preference })), true);

  for (const patch of [{ margin: 0 }, { margin: -0.1 }, { unwanted: 0.4 }, { selected: 0.1 }, { score: 0.42 }]) {
    assert.equal(canAutoSelectImage(candidates({ ...patch, preference: 1, trainedLabels: 256 })), false);
  }
  assert.equal(canAutoSelectImage(candidates({ contrast: null, margin: 0, selected: 0.37 })), false);
  assert.equal(canAutoSelectImage(candidates({ contrast: null, margin: 0, selected: 0.4 })), true);
  const imgs = candidates();
  assert.equal(canAutoSelectImage([...imgs, { ...imgs[1], ml: { ...imgs[1].ml, score: 0.49 } }]), false);
  assert.equal(canAutoSelectImage(candidates({ belowThreshold: true })), false);

  for (const bad of [undefined, [], imgs.slice(0, 1)]) assert.equal(canAutoSelectImage(bad), false);
  const [first, second] = imgs;
  for (const alt of [null, { ...second, url: '' }, { ...second, ml: undefined }, { ...second, ml: { ...second.ml, model: 'other' } },
    { ...second, ml: { ...second.ml, sense: 'financial bank' } }, { ...second, ml: { ...second.ml, score: NaN } }, { ...second, ml: { ...second.ml, selected: NaN } }]) {
    assert.equal(canAutoSelectImage([first, alt]), false);
  }
  for (const patch of [{ sense: '' }, { sense: undefined }, { selected: NaN }, { margin: NaN }, { unwanted: NaN }, { score: NaN }]) {
    assert.equal(canAutoSelectImage(candidates(patch)), false);
  }

  const weakShortlist = candidates({ selected: 0.08, unwanted: 0.02, contrast: null, margin: 0 });
  assert.equal(passesImageSemanticGate(weakShortlist[0].ml), true);
  assert.equal(canAutoSelectImage(weakShortlist), false);
});

test('uncertainty flags tight margins/boundaries and choices emit bounded relative preference labels', () => {
  assert.equal(isUncertainImageMatch(candidates({ preference: 0.78, selected: 0.42, margin: 0.2, score: 0.52 })).uncertain, false);
  assert.equal(isUncertainImageMatch(candidates({ score: 0.43 })).uncertain, true);
  assert.equal(isUncertainImageMatch(candidates({ margin: 0.082 })).uncertain, true);

  const word = { word: 'run' }, selected = { url: 'running-fox', sourceUrl: 'source-running' };
  const viewed = [{ url: 'running-fox' }, { url: 'alias', sourceUrl: 'source-running' }, { url: 'standing-fox', sourceUrl: 'source-standing' },
    { url: 'standing-copy', sourceUrl: 'source-standing' }, { url: 'running-side' }, { url: 'running-front' }, { url: 'fourth-alternative' }];
  const labels = imageChoiceLabels(word, selected, viewed);
  assert.deepEqual(labels.map(i => [i.action, i.image.url]), [['good', 'running-fox'], ['less-preferred', 'standing-fox'], ['less-preferred', 'running-side'], ['less-preferred', 'running-front']]);
  assert.ok(labels.slice(1).every(i => i.preferredImage === selected));
  assert.deepEqual(imageChoiceLabels(word, selected).map(i => i.action), ['good']);
  assert.deepEqual(imageChoiceLabels(word, null, viewed), []);
  assert.deepEqual(imageReplacementLabels(word, viewed[2], selected).map(i => i.action), ['good', 'less-preferred']);
});

test('image quotas and evaluation selection enforce per-prompt fairness, deduplication, and 6/9 caps', () => {
  assert.deepEqual(imageCandidateBudgets(0), []);
  assert.deepEqual(imageCandidateBudgets(Infinity), []);
  assert.deepEqual([1, 2, 3, 4, 5].map(n => imageCandidateBudgets(n)), [[3], [3, 3], [3, 3, 3], [3, 2, 2, 2], [2, 2, 2, 2, 1]]);
  for (let count = 1; count <= 30; count++) {
    const totals = Array(count).fill(0);
    for (let page = 1; page <= count; page++) {
      const b = imageCandidateBudgets(count, page);
      assert.equal(b.reduce((s, n) => s + n, 0), Math.min(9, count * 3));
      assert.ok(Math.max(...b) <= 3 && Math.max(...b) - Math.min(...b) <= 1);
      b.forEach((n, i) => { totals[i] += n; });
    }
    assert.equal(new Set(totals).size, 1);
  }

  const cands = Array.from({ length: 4 }, (_, s) => Array.from({ length: 10 }, (_, i) => ({ url: `https://budget.test/${s}/${i}.jpg`, visualScene: `scene ${s}` }))).flat();
  const selected = imageEvaluationCandidates(cands);
  assert.equal(selected.length, 9);
  assert.deepEqual([0, 1, 2, 3].map(i => selected.filter(img => img.visualScene === `scene ${i}`).length), [3, 2, 2, 2]);
  assert.deepEqual(imageEvaluationCandidates(selected, 2), selected);
  assert.deepEqual(imageEvaluationCandidates([selected[0], ...selected]), selected);
  assert.equal(cands.length, 40);
  const anon = cands.map(({ visualScene, ...img }) => img);
  assert.deepEqual(imageEvaluationCandidates(anon), anon.slice(0, 9));

  const pool = Array.from({ length: 3 }, (_, s) => Array.from({ length: 3 }, (_, i) => ({ url: `https://progressive.test/${s}/${i}.jpg`, visualScene: `scene ${s}` }))).flat();
  const first = imageEvaluationCandidates(pool, 1, 6);
  assert.equal(first.length, 6);
  assert.deepEqual([0, 1, 2].map(i => first.filter(img => img.visualScene === `scene ${i}`).length), [2, 2, 2]);
  assert.equal(imageEvaluationCandidates(pool, 1, 45).length, 9);
});
