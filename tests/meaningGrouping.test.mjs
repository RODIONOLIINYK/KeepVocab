import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { consolidateEntrySenses, groupEntrySensesLocally, meaningPairKey } from '../js/services/localSenseGrouping.js';
import { allEntrySenses, areSensesNearDuplicate, groupSimilarSenses } from '../js/services/learningDefinitions.js';
import { fetchWordEntry, prepareBulkLearnerExplanations, wordEntryToWord } from '../js/services/wordEntry.js';
import { bulkResultToWord } from '../js/services/bulkWords.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { saveGeminiSettings } from '../js/services/geminiSettings.js';
import { CLIP_DIMENSION, CLIP_TAG, MEANING_EMBEDDING_CENTER } from '../js/ml/clipConfig.js';
import { MEANING_COMPARISON_VERSION } from '../js/services/meaningText.js';
import { EQUIVALENCE_HEAD_VERSION } from '../js/services/learnedHeads.js';
import { remapMeaningDrafts } from '../js/components/AddWordModal.js';
import { duplicateMeaningGroups } from '../js/components/LibraryView.js';
import { geminiResponse } from './helpers/testEnv.mjs';

const loadFixture = async name => JSON.parse(await readFile(new URL(`./fixtures/learner-meaning-consolidation/${name}.json`, import.meta.url)));
const [plastic, training, yieldFixture] = await Promise.all(['plastic', 'training', 'yield'].map(loadFixture));
const sense = (id, definition, fields = {}) => ({ id, word: 'plausible', partOfSpeech: 'adjective', definition, ...fields });
const regSense = (id, definition, partOfSpeech = 'noun', word = 'probe') => ({ id, word, definition, sourceDefinition: definition, partOfSpeech });
const vSense = (id, definition) => ({ id, word: 'testword', partOfSpeech: 'verb', definition });
const vEntry = { word: 'testword', senses: [vSense('a', 'To commence.'), vSense('b', 'To start doing something.')] };
const basis = i => Array.from({ length: CLIP_DIMENSION }, (_, j) => Number(i === j));
const embeddingAt = (i = 0) => {
  const c = MEANING_EMBEDDING_CENTER, s = Math.sqrt(1 - c.reduce((a, x) => a + x * x, 0)) / Math.hypot(c[i], c[i + 1]);
  return c.map((x, k) => x + (k === i ? s * c[i + 1] : k === i + 1 ? -s * c[i] : 0));
};
const equivHead = bias => ({ version: EQUIVALENCE_HEAD_VERSION, encoder: CLIP_TAG, dimension: CLIP_DIMENSION, wProd: Array(CLIP_DIMENSION).fill(0), wDiff: Array(CLIP_DIMENSION).fill(0), comparisonVersion: MEANING_COMPARISON_VERSION, threshold: 0.9, scorer: { weights: Array(11).fill(0), mean: Array(11).fill(0), scale: Array(11).fill(1), bias } });
const group = members => ({ members, definition: 'To start doing something.', usageNote: '' });
const isRefSense = s => /\bsynonym of\b/i.test(s.sourceDefinition || s.definition);
const yieldNounSenses = indices => indices.map(i => ({ ...yieldFixture.senses[i], word: yieldFixture.word }));
const userJudgment = (word, pos, a, b, label = 0) => ({ source: 'user', label, key: meaningPairKey(word, pos, a, b) });

function geminiOpts(groups, records = []) {
  let calls = 0;
  return {
    storage: new MemoryStorage(), settings: { apiKey: 'synthetic-local-test-key', enabled: true },
    meaningLearningState: { records, head: null }, encodeDefinitionTexts: async () => null,
    fetchImpl: async (_u, req) => { calls++; const prompt = JSON.parse(req.body).contents[0].parts[0].text, parts = JSON.parse(prompt.split('Parts: ')[1]); return geminiResponse({ parts: { p0: typeof groups === 'function' ? groups(parts, prompt) : groups } }); },
    get calls() { return calls; }
  };
}
function fixtureOpts(fixture = plastic, transform = x => x) {
  const storage = new MemoryStorage(), calls = [];
  saveGeminiSettings({ apiKey: 'validation-key-not-a-real-api-key', textModel: fixture.model }, storage, { silent: true });
  return { storage, calls, fetchImpl: async (_u, req) => {
    const body = JSON.parse(req.body); calls.push(body);
    const parts = JSON.parse(body.contents[0].parts[0].text.split('Parts: ')[1]);
    const origIds = fixture.entry.senses.map((s, i) => isRefSense(s) ? null : i).filter(i => i !== null);
    const groups = structuredClone(fixture.groups).map(g => ({ ...g, members: g.members.map(id => String(origIds[Number(id)])) }));
    fixture.entry.senses.forEach((s, i) => { if (isRefSense(s)) groups.push({ members: [String(i)], definition: s.definition, usageNote: '' }); });
    return geminiResponse(transform({ parts: Object.fromEntries(parts.map(p => [p.id, groups.filter(g => g.members.every(id => p.senses.some(s => s.id === id)))])) }));
  } };
}

test('exact grammar variants group without inference and preserve the matching example attribution', async () => {
  const a = sense('a', 'Seeming to be correct or likely to be true and reasonable.');
  const b = sense('b', '(UK) Seeming to be correct or likely to be true and reasonable.', { example: 'That explanation sounds plausible.', sourceUrl: 'https://dictionary.example/b', exampleSourceUrl: 'https://dictionary.example/example', exampleAttribution: 'Example author', exampleLicense: 'CC BY' });
  const original = { word: 'plausible', senses: [a, b] }, before = structuredClone(original), storage = new MemoryStorage(); let calls = 0;
  const res = await groupEntrySensesLocally(original, { storage, encodeDefinitionTexts: async () => { calls++; return [embeddingAt(0), embeddingAt(0)]; } });
  assert.equal(res.senses.length, 1); assert.ok(res.senses[0].definition.includes('correct') && /likely|probably/.test(res.senses[0].definition));
  assert.deepEqual(res.senses[0].sourceDefinitions, [a.definition, b.definition]);
  assert.equal(res.senses[0].exampleAttribution, 'Example author'); assert.equal(res.senses[0].exampleSourceUrl, b.exampleSourceUrl);
  assert.deepEqual(res.senses[0].groupedSenses, [a, b]); assert.deepEqual(original, before);
  const restarted = await groupEntrySensesLocally({ ...original, senses: [a, { ...b, exampleAttribution: 'Updated author' }] }, { storage, encodeDefinitionTexts: () => assert.fail('Reuse grouping cache') });
  assert.equal(restarted.senses[0].exampleAttribution, 'Updated author'); assert.equal(calls, 0, 'Exact grammar variants do not require statistical inference');
  const service = new DriveSyncService(new MemoryStorage()), saved = service.addWord(res.senses[0]);
  assert.equal(service.getWords().find(w => w.id === saved.id).groupedSenses.length, 2);
});
test('only senses of the same word and part of speech are eligible for local grouping', async () => {
  const a = sense('a', 'Used for people.');
  for (const other of [{ word: 'other' }, { partOfSpeech: 'noun' }]) assert.equal((await groupEntrySensesLocally({ word: a.word, senses: [a, sense('b', a.definition, other)] }, { storage: null, encodeDefinitionTexts: () => assert.fail('Different words or parts of speech cannot be candidates') })).senses.length, 2);
});
test('distant centered vectors, unavailable encoder and encoder failure keep separate meanings', async () => {
  const entry = { word: 'plausible', senses: [sense('a', 'An explanation supported by facts and likely to be true.'), sense('b', 'A reasonable account that could be believed.')] };
  for (const encodeDefinitionTexts of [async () => [embeddingAt(0), embeddingAt(2)], async () => null, async () => { throw new Error('offline'); }]) assert.equal((await groupEntrySensesLocally(entry, { storage: new MemoryStorage(), encodeDefinitionTexts })).senses.length, 2);
});
test('uncalibrated centered similarity offers low-overlap wording for review and reuses scores', async () => {
  const a = sense('a', 'To commence.', { word: 'begin', partOfSpeech: 'verb' }), b = sense('b', '(UK) To start doing something.', { word: 'begin', partOfSpeech: 'verb' });
  assert.equal(areSensesNearDuplicate(a, b), false);
  const grouped = await groupEntrySensesLocally({ word: 'begin', senses: [a, b] }, { storage: null, encodeDefinitionTexts: async texts => { assert.deepEqual(texts, ['to commence.', 'to start doing something.']); return [embeddingAt(0), embeddingAt(0)]; } });
  assert.equal(grouped.senses.length, 2); assert.equal(grouped.meaningReviewScores.length, 1);
  assert.equal((await groupEntrySensesLocally(grouped, { storage: null, reuseSemanticScoresOnly: true })).senses.length, 2);
});
test('uncalibrated centered similarity cannot automatically merge opposite meanings', async () => {
  const senses = [sense('a', 'Permitted to enter.'), sense('b', 'Not allowed to enter.')], center = MEANING_EMBEDDING_CENTER, first = embeddingAt(0), second = embeddingAt(2);
  for (const sim of [0.449, 0.451]) {
    const vec = center.map((v, i) => v + sim * (first[i] - v) + Math.sqrt(1 - sim ** 2) * (second[i] - v));
    assert.equal((await groupEntrySensesLocally({ word: senses[0].word, senses }, { storage: null, encodeDefinitionTexts: async () => [first, vec] })).senses.length, 2);
  }
});
test('an explicit Different meanings judgment splits a model merge in the current lookup without rerunning inference', async () => {
  const a = sense('a', 'Permitted to enter.'), b = sense('b', 'Forbidden to enter.');
  const grouped = { word: a.word, senses: groupSimilarSenses([a, b], { matches: () => true }) };
  assert.equal(grouped.senses.length, 1);
  const regrouped = await groupEntrySensesLocally(grouped, { storage: null, reuseSemanticScoresOnly: true, meaningLearningState: { records: [userJudgment(a.word, a.partOfSpeech, a.definition, b.definition)] } });
  assert.equal(regrouped.senses.length, 2); assert.equal(regrouped.senseConsolidation.userReviewed, true);
});
test('complete linkage prevents transitive merging and a valid example selects the whole source record', () => {
  const senses = ['a', 'b', 'c'].map((id, i) => sense(id, `A plausible explanation ${i}.`));
  assert.equal(groupSimilarSenses(senses, { matches: (a, b) => Math.abs(Number(a.definition.at(-2)) - Number(b.definition.at(-2))) < 2 }).length, 2);
});
test('offline lexical fallback preserves no and non- qualifications in otherwise matching definitions', async () => {
  for (const [a, b] of [
    ['A domesticated carnivorous mammal with soft fur and whiskers.', 'A non-domesticated carnivorous mammal with soft fur and whiskers.'],
    ['A small animal that has a tail and fur.', 'A small animal that has no tail and fur.']
  ]) assert.equal((await groupEntrySensesLocally({ word: 'probe', senses: [sense('a', a), sense('b', b)] }, { storage: new MemoryStorage(), encodeDefinitionTexts: async () => null })).senses.length, 2, `${a} / ${b}`);
});
test('the local model grows a consistent group past two despite an earlier weaker passing pair', async () => {
  const [outside, ...members] = yieldNounSenses([16, 12, 13, 14, 15]), ids = new Set(members.map(m => m.id));
  for (const count of [3, 4]) {
    const res = await groupEntrySensesLocally({ word: 'yield', senses: [outside, ...members.slice(0, count)] }, {
      storage: null, scoreMeaningPairs: async (s, pairs) => pairs.map(([a, b]) => ids.has(s[a].id) && ids.has(s[b].id) ? 0.99 : s[a].id === members[0].id || s[b].id === members[0].id ? 0.7 : 0.05)
    });
    assert.deepEqual(res.senses.map(s => s.groupedSenses.map(m => m.id)), [[outside.id], members.slice(0, count).map(m => m.id)]);
    assert.equal(res.meaningInference.comparedPairs, count * (count + 1) / 2);
  }
});
test('confirmed equivalences extend a group, while an explicit distinction still blocks it', async () => {
  const src = yieldNounSenses([12, 13, 14, 15]), j = (a, b, l) => userJudgment('yield', 'noun', src[a].definition, src[b].definition, l);
  const confs = [j(0, 1, 1), j(1, 2, 1), j(2, 3, 1)], opts = { storage: null, scoreMeaningPairs: async (_s, pairs) => pairs.map(() => 0.05) };
  assert.deepEqual((await groupEntrySensesLocally({ word: 'yield', senses: src }, { ...opts, meaningLearningState: { records: confs } })).senses.map(s => s.groupedSenses.map(m => m.id)), [src.map(s => s.id)]);
  assert.deepEqual((await groupEntrySensesLocally({ word: 'yield', senses: src }, { ...opts, meaningLearningState: { records: [...confs, j(0, 3, 0)] } })).senses.map(s => s.groupedSenses.map(m => m.id)), [src.slice(0, 3).map(s => s.id), [src[3].id]]);
});

test('plastic uses semantic groups within POS, with all choices visible and every original recoverable', async () => {
  const opts = fixtureOpts(), before = structuredClone(plastic.entry), res = await consolidateEntrySenses(plastic.entry, opts);
  assert.equal(res.senses.length, 9); assert.equal(res.senseConsolidation.originalCount, 13);
  const originals = allEntrySenses(res).flatMap(s => s.groupedSenses);
  assert.equal(originals.length, 13); assert.equal(new Set(originals.map(s => s.id)).size, 13);
  for (const g of allEntrySenses(res)) assert.equal(new Set(g.groupedSenses.map(s => s.partOfSpeech)).size, 1);
  assert.ok(res.senses.some(s => s.partOfSpeech === 'adjective' && s.groupedSenses.length > 1));
  assert.ok(res.senses.some(s => s.partOfSpeech === 'adjective' && s.groupedSenses.length === 2));
  assert.equal(res.senses.find(isRefSense).definition, plastic.entry.senses.find(isRefSense).definition);
  assert.deepEqual(plastic.entry, before); assert.equal(opts.calls.length, 1);
  const enums = Object.values(opts.calls[0].generationConfig.responseSchema.properties.parts.properties).map(s => s.items.properties.members.items.enum);
  assert.ok(enums.every((ids, i) => enums.every((other, j) => i === j || ids.every(id => !other.includes(id)))));
});
test('cache reuse preserves grouping without another request, and changing exact source invalidates it', async () => {
  const opts = fixtureOpts(), first = await consolidateEntrySenses(plastic.entry, opts);
  assert.deepEqual(await consolidateEntrySenses(plastic.entry, { ...opts, fetchImpl: () => assert.fail('Use exact grouping cache') }), first);
  assert.equal(opts.calls.length, 1);
  const changed = structuredClone(plastic.entry); changed.senses[0].definition += ' Additional source qualification.'; changed.senses[0].sourceDefinition = changed.senses[0].definition;
  await consolidateEntrySenses(changed, opts); assert.equal(opts.calls.length, 2);
});
test('cross-POS, omitted or duplicate model members fail closed and do not erase dictionary meanings', async () => {
  for (const mutate of [
    r => { const p = Object.values(r.parts); p[0][0].members.push(...p[1].shift().members); return r; },
    r => { Object.values(r.parts)[0].shift(); return r; },
    r => { const g = Object.values(r.parts)[0][0]; g.members.push(g.members[0]); return r; }
  ]) {
    const res = await consolidateEntrySenses(plastic.entry, fixtureOpts(plastic, mutate));
    assert.equal(allEntrySenses(res).length, 13); assert.ok(res.consolidationWarning); assert.equal(res.senseConsolidation.source, 'local');
  }
});
test('full lookup, bulk specialized selection and persisted originals keep the selected exact group', async () => {
  const opts = fixtureOpts();
  opts.storage.setItem('keepvocab_dictionary_cache_v5', JSON.stringify({ plastic: { cachedAt: Date.now(), data: plastic.entry } }));
  const entry = await fetchWordEntry('plastic', 'english', { ...opts, translationLanguage: 'en' });
  assert.equal(entry.senses.length, 9, entry.consolidationWarning); assert.equal(opts.calls.length, 1, 'Consolidation replaces another explanation pass');
  const index = entry.senses.length - 1, expected = allEntrySenses(entry)[index];
  assert.equal(bulkResultToWord({ status: 'ready', data: entry }, index).definition, expected.definition);
  assert.equal(wordEntryToWord(entry, index).definition, expected.definition);
  const prepared = await prepareBulkLearnerExplanations([{ status: 'ready', data: entry, selectedSenseIndex: index }], { fetchImpl: () => assert.fail('Grouped senses need no paid rewrite') });
  assert.equal(allEntrySenses(prepared[0].data)[index].definition, expected.definition);
  const service = new DriveSyncService(new MemoryStorage()), grouped = entry.senses.find(s => s.groupedSenses.length > 1);
  const saved = service.addWord(wordEntryToWord({ ...entry, senses: [grouped], additionalSenses: [] }));
  assert.equal(service.getWords().find(w => w.id === saved.id).groupedSenses.length, grouped.groupedSenses.length);
});
test('unconfigured or disabled consolidation uses local dictionary fallback without a paid request', async () => {
  for (const opts of [{ storage: new MemoryStorage() }, { ...fixtureOpts(), consolidateSenses: false }]) assert.equal(allEntrySenses(await consolidateEntrySenses(plastic.entry, { ...opts, fetchImpl: () => assert.fail('No new API request') })).length, 13);
});
test('semantic grouping resolves two or three remaining meanings rather than requiring four', async () => {
  const probe = { word: 'grouping-probe', senses: ['Paying careful attention to details.', 'Paying close careful attention to details.', 'Able to bend repeatedly.', 'Flexible and easy to bend.'].map((definition, i) => ({ id: 'abcd'[i], partOfSpeech: 'adjective', definition })) };
  const probeFx = { entry: probe, model: plastic.model, groups: [{ members: ['0', '1'], priority: 'core', definition: 'Careful about details.', usageNote: '' }, { members: ['2', '3'], priority: 'core', definition: 'Able to bend easily.', usageNote: '' }] };
  const stalled = fixtureOpts(probeFx), grouped = await consolidateEntrySenses(probe, { ...stalled, encodeDefinitionTexts: async () => probe.senses.map((_, i) => basis(i)) });
  assert.equal(stalled.calls.length, 1); assert.equal(grouped.senses.length, 2);
  assert.doesNotMatch(stalled.calls[0].contents[0].parts[0].text, /hydrocarbon|payment cards|malleable|Plastic Paddy/i);
  for (const size of [2, 3]) {
    const fx = { ...probeFx, entry: { ...probe, senses: probe.senses.slice(0, size) }, groups: [probeFx.groups[0], ...(size === 3 ? [{ members: ['2'], definition: probe.senses[2].definition, usageNote: '' }] : [])] };
    const opts = fixtureOpts(fx), res = await consolidateEntrySenses(fx.entry, { ...opts, encodeDefinitionTexts: async () => null });
    assert.equal(opts.calls.length, 1); assert.equal(res.senses.length, size - 1);
  }
});
test('partial rule grouping remains atomic while semantic resolution merges other paraphrases', async () => {
  const entry = { word: 'charge', senses: ['An accusation.', '(countable) An accusation.', 'The amount of money levied for a service.', 'A fee paid for a service.'].map((definition, i) => ({ id: 'abcd'[i], partOfSpeech: 'noun', definition })) };
  const opts = geminiOpts(parts => {
    assert.equal(parts[0].senses.length, 3, 'Duplicate rule group is one semantic input'); assert.equal(parts[0].senses[0].sourceDefinitions.length, 2);
    return [{ members: ['0'], definition: 'An accusation.', usageNote: '' }, { members: ['1', '2'], definition: 'An amount of money paid for a service.', usageNote: '' }];
  });
  const res = await consolidateEntrySenses(entry, opts);
  assert.equal(opts.calls, 1); assert.equal(res.senses.length, 2); assert.deepEqual(res.senses.map(s => s.groupedSenses.length), [2, 2]);
  assert.deepEqual(new Set(res.senses.flatMap(s => s.groupedSenses.map(o => o.id))), new Set(['a', 'b', 'c', 'd']));
});
test('ordinary bulk dictionary preparation makes no automatic Gemini wording request', async () => {
  await prepareBulkLearnerExplanations([{ status: 'ready', data: { word: 'careful', senses: [{ definition: 'Characterized by close attention to details.' }] } }], { ...fixtureOpts(), fetchImpl: () => assert.fail('No implicit AI wording request') });
});
test('training uses the recorded Gemini fallback to merge the action gloss with skills, keeping upbringing and POS distinct', async () => {
  const opts = fixtureOpts(training), res = await consolidateEntrySenses(training.entry, { ...opts, encodeDefinitionTexts: async texts => texts.map((_, i) => basis(i)) });
  assert.equal(opts.calls.length, 1); assert.equal(res.senses.length, 5);
  assert.deepEqual(res.senses.find(s => s.groupedSenses.length === 2).groupedSenses.map(s => s.definition), ['Action of the verb to train.', 'The activity of imparting and acquiring skills.']);
  assert.ok(res.senses.some(s => s.definition === 'The result of good social upbringing.'));
  assert.equal(allEntrySenses(res).flatMap(s => s.groupedSenses).length, 6);
  assert.ok(res.senses.every(s => new Set(s.groupedSenses.map(o => o.partOfSpeech)).size === 1));
  assert.deepEqual(res.rawDictionarySenses, training.entry.rawDictionarySenses);
});

test('Gemini can split a local statistical merge, while retaining all original senses', async () => {
  const opts = geminiOpts(parts => { assert.equal(parts[0].senses.length, 2); return [group(['0']), group(['1'])]; });
  opts.meaningLearningState.head = equivHead(10); opts.encodeDefinitionTexts = async texts => texts.map(() => embeddingAt(0));
  const res = await consolidateEntrySenses(vEntry, opts);
  assert.equal(opts.calls, 1); assert.equal(res.senses.length, 2); assert.deepEqual(res.senses.flatMap(s => s.groupedSenses.map(x => x.id)), ['a', 'b']);
});
test('a user distinction protects that pair without disabling Gemini for other meanings', async () => {
  const records = [userJudgment(vEntry.word, 'verb', vEntry.senses[0].definition, vEntry.senses[1].definition)];
  const opts = geminiOpts((parts, prompt) => { assert.match(prompt, /User-confirmed distinct ID pairs/); assert.equal(parts[0].senses.length, 4); return [group(['0']), group(['1']), group(['2', '3'])]; }, records);
  const res = await consolidateEntrySenses({ ...vEntry, senses: [...vEntry.senses, vSense('c', 'To take into custody.'), vSense('d', 'To arrest someone.')] }, opts);
  assert.equal(opts.calls, 1); assert.deepEqual(res.senses.map(s => s.groupedSenses.length), [1, 1, 2]);
});
test('Gemini output contradicting a saved distinction fails closed with a visible warning', async () => {
  const res = await consolidateEntrySenses(vEntry, geminiOpts([group(['0', '1'])], [userJudgment(vEntry.word, 'verb', vEntry.senses[0].definition, vEntry.senses[1].definition)]));
  assert.equal(res.senses.length, 2); assert.match(res.consolidationWarning, /contradicted/); assert.equal(res.meaningInference.gemini, 'failed');
});
test('a calibrated equivalence rejection overrides high generic cosine similarity', async () => {
  const res = await groupEntrySensesLocally(vEntry, { storage: null, meaningLearningState: { records: [], head: equivHead(-10) }, encodeDefinitionTexts: async texts => texts.map(() => embeddingAt(0)) });
  assert.equal(res.senses.length, 2); assert.equal(res.meaningInference.scorer, 'calibrated-equivalence');
});
test('a calibrated equivalence acceptance merges low-cosine pairs and is reused during manual regrouping', async () => {
  const state = { records: [], head: equivHead(10) };
  const res = await groupEntrySensesLocally(vEntry, { storage: null, meaningLearningState: state, encodeDefinitionTexts: async texts => texts.map((_, i) => basis(i)) });
  assert.equal(res.senses.length, 1);
  assert.equal((await groupEntrySensesLocally(res, { storage: null, meaningLearningState: state, reuseSemanticScoresOnly: true, encodeDefinitionTexts: () => assert.fail('Manual regrouping should reuse exact-model evidence') })).senses.length, 1);
});
test('regrouping without any cached scores does not claim cached inference', async () => {
  assert.equal((await groupEntrySensesLocally(vEntry, { storage: null, meaningLearningState: { records: [], head: null }, reuseSemanticScoresOnly: true })).meaningInference.local, 'unavailable');
});
test('unavailable calibrated anchor evidence cannot claim an active scored model', async () => {
  let calls = 0;
  const res = await groupEntrySensesLocally(vEntry, { storage: null, meaningLearningState: { records: [], head: equivHead(10) }, encodeDefinitionTexts: async texts => ++calls === 1 ? texts.map(() => embeddingAt(0)) : null });
  assert.equal(res.senses.length, 2); assert.equal(res.meaningInference.local, 'unavailable');
  assert.match(res.meaningInference.reason, /Calibrated/); assert.equal(res.meaningEquivalenceModel, undefined);
  assert.notEqual((await groupEntrySensesLocally(res, { storage: null, meaningLearningState: { records: [], head: equivHead(10) }, reuseSemanticScoresOnly: true })).meaningInference.scorer, 'calibrated-equivalence');
});
test('Gemini consolidation retains local review scores and a later judgment preserves other Gemini groups', async () => {
  const input = { ...vEntry, senses: [...vEntry.senses, vSense('c', 'To arrest a person.'), vSense('d', 'To take someone into custody.')] };
  const opts = geminiOpts((_p, prompt) => prompt.includes('[["0","1"]]') ? [group(['0']), group(['1']), group(['2', '3'])] : [group(['0', '1']), group(['2', '3'])]);
  opts.encodeDefinitionTexts = async texts => texts.map(() => embeddingAt(0));
  const first = await consolidateEntrySenses(input, opts);
  assert.equal(first.senses.length, 2); assert.ok(first.meaningReviewScores.length > 0);
  opts.meaningLearningState.records = [userJudgment(vEntry.word, 'verb', vEntry.senses[0].definition, vEntry.senses[1].definition)];
  assert.deepEqual((await consolidateEntrySenses(first, { ...opts, reuseSemanticScoresOnly: true })).senses.map(s => s.groupedSenses.length), [1, 1, 2]);
});
test('an installed reference scorer owns grouping even with a Gemini key', async () => {
  const opts = geminiOpts(() => assert.fail('Unexpected Gemini request')); let calls = 0;
  const res = await consolidateEntrySenses(vEntry, { ...opts, scoreMeaningPairs: async (_s, pairs) => { calls++; return pairs.map(() => 0.99); } });
  assert.equal(calls, 1); assert.equal(opts.calls, 0); assert.equal(res.meaningGroupingProvider, 'local'); assert.equal(res.senses.length, 1);
});

test('former content-specific shortcuts now send paraphrases to the encoder', async () => {
  for (const [word, pos, defs] of [
    ['apple', 'noun', ['A common, firm, round fruit produced by a tree of the genus Malus.', 'The fruit of the tree Malus domestica, chiefly with a green, red, or yellow skin, cultivated in temperate climates for cidermaking, cooking, and eating.']],
    ['banana', 'noun', ['A long yellow fruit produced by a plant of the genus Musa.', 'The fruit of the plant Musa acuminata, cultivated for eating.']],
    ['charge', 'verb', ['(transitive) To replenish energy to (a battery, or a device containing a battery) by use of an electrical device plugged into a power outlet.', '(intransitive, of a battery or a device containing a battery) To replenish energy.']],
    ['run', 'verb', ['(intransitive) Of a machine, including computer programs, to be operating or working normally.', '(transitive) To make a machine operate.']]
  ]) {
    const senses = defs.map((d, i) => regSense(String(i), d, pos, word)); let sent = 0;
    const res = await groupEntrySensesLocally({ word, senses }, { storage: null, encodeDefinitionTexts: async texts => { sent = texts.length; return null; } });
    assert.equal(sent, 2, word); assert.deepEqual(res.senses.flatMap(s => s.groupedSenses), senses);
  }
});
test('regrouping keeps selection and manual fields attached to original senses without duplicating merged edits on split', () => {
  const a = regSense('a', 'First meaning.'), b = regSense('b', 'Equivalent wording.'), c = regSense('c', 'Another meaning.');
  const edited = { ...a, definition: 'My edited definition.', example: 'An edited example.', translation: 'My translation.' }, combined = { ...a, id: 'merged', groupedSenses: [a, b] };
  const state = remapMeaningDrafts({ drafts: [edited, b, c], selected: new Set(['a', 'c']), focused: 'a' }, [combined, c]);
  assert.deepEqual([...state.selected], ['merged', 'c']); assert.equal(state.focused, 'merged');
  assert.equal(state.drafts.get('merged').definition, edited.definition); assert.deepEqual(state.drafts.get('merged').groupedSenses, [a, b]);
  const split = remapMeaningDrafts({ drafts: [{ ...combined, definition: 'Edited combined definition.' }], selected: new Set(['merged']), focused: 'merged' }, [a, b]);
  assert.deepEqual([...split.selected], ['a', 'b']); assert.equal(split.drafts.get('a').definition, a.definition); assert.equal(split.drafts.get('b').definition, b.definition);
});
test('only unresolved senses with the same part of speech are sent to the encoder', async () => {
  const senses = [regSense('a', 'A reasonable explanation supported by facts and evidence.', 'adjective'), regSense('b', 'A reasonable explanation supported by facts and observations.', 'adjective'), regSense('unrelated', 'A container for water.', 'noun')];
  let texts = []; await groupEntrySensesLocally({ word: 'probe', senses }, { storage: null, encodeDefinitionTexts: async input => { texts = input; return null; } });
  assert.equal(texts.length, 2); assert.ok(!texts.includes(senses[2].definition));
});
test('regrouping a cached entry neither duplicates originals nor loses a source', async () => {
  const a = regSense('a', 'To produce as a result.', 'verb'), b = regSense('b', '(US) To produce as a result.', 'verb'), c = regSense('c', 'To give way under force.', 'verb');
  const opts = { storage: null, encodeDefinitionTexts: async () => null };
  const second = await consolidateEntrySenses(await consolidateEntrySenses({ word: 'probe', senses: [a, b, c], rawDictionarySenses: [a, b, c] }, opts), opts);
  assert.equal(second.senseConsolidation.originalCount, 3); assert.equal(second.senses.length, 2);
  assert.deepEqual(second.senses.flatMap(s => s.groupedSenses.map(o => o.id)).sort(), ['a', 'b', 'c']);
});
test('additional source glosses survive regrouping alongside the raw dictionary snapshot', async () => {
  const a = regSense('raw-a', 'An accusation.'), b = regSense('extra-b', 'An accusation by a person or organization.');
  const res = await consolidateEntrySenses({ word: 'probe', rawDictionarySenses: [a], senses: [{ ...a, groupedSenses: [a, b] }] }, { storage: null, encodeDefinitionTexts: async () => null });
  assert.equal(res.senseConsolidation.originalCount, 2); assert.deepEqual(res.senses.flatMap(s => s.sourceDefinitions), [a.definition, b.definition]);
});
test('Library merge uses persisted IDs, uses matching words, and retains originals and review counts', () => {
  const service = new DriveSyncService(new MemoryStorage());
  const defs = ['A common, firm, round fruit produced by a tree of the genus Malus.', '(countable) A common, firm, round fruit produced by a tree of the genus Malus.'];
  const records = defs.map((definition, i) => service.addWord({ word: 'apple', partOfSpeech: 'noun', definition, groupedSenses: [regSense(`dictionary-${i}`, definition, 'noun', 'apple')], practiceStats: { attempts: i + 1, recalled: i + 1 } }, 'November 2026 Vocabulary'));
  const groups = duplicateMeaningGroups(records);
  assert.equal(groups.length, 1); assert.deepEqual(new Set(groups[0].mergedSenseIds), new Set(records.map(r => r.id)));
  assert.ok(groups[0].mergedSenseIds.every(id => !id.startsWith('dictionary-')));
  const merged = service.mergeWordMeanings(groups[0].mergedSenseIds);
  assert.equal(service.getAllWords().length, 1); assert.equal(merged.groupedSenses.length, 2);
  assert.deepEqual(new Set(merged.sourceDefinitions), new Set(defs)); assert.equal(merged.practiceStats.attempts, 3);
  const tree = service.addWord({ word: 'apple', partOfSpeech: 'noun', definition: 'A tree of the genus Malus, cultivated for its fruit.' }, 'November 2026 Vocabulary');
  assert.throws(() => service.mergeWordMeanings([merged.id, tree.id]), /near-identical/);
});
