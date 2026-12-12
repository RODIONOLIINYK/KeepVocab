import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { meaningComparisonText, meaningEmbeddingText, meaningWords, countMatchingMeaningWords } from '../js/services/meaningText.js';
import { areSensesNearDuplicate, entrySensesForMode } from '../js/services/learningDefinitions.js';
import { consolidateEntrySenses, groupEntrySensesLocally, embedMeaningAnchors, pairEvidence } from '../js/services/localSenseGrouping.js';
import { fetchWordDetails } from '../js/services/dictionaryApi.js';
import { bulkResultToWord } from '../js/services/bulkWords.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { CLIP_DIMENSION } from '../js/ml/clipConfig.js';
import { jsonResponse } from './helpers/testEnv.mjs';

const sense = (word, definition, fields = {}) => ({ word, definition, partOfSpeech: 'verb', ...fields });
const basis = i => Array.from({ length: CLIP_DIMENSION }, (_, j) => Number(i === j));

test('comparison removes editorial annotations while preserving semantic qualifiers and unmatched text', () => {
  for (const [input, expected] of [
    ['(transitive or intransitive, especially US) To give way.', 'To give way.'],
    ['(US [informal]) To carry (something) from one place [chiefly UK] to another.', 'To carry (something) from one place to another.'],
    ['(computing, intransitive) To execute a program.', '(computing) To execute a program.'],
    ['To flow (intransitive, of liquids) smoothly.', 'To flow (of liquids) smoothly.'],
    ['(mathematics) A set with an operation.', '(mathematics) A set with an operation.'],
    ['To replenish energy to (a battery, or a device containing a battery).', 'To replenish energy to (a battery, or a device containing a battery).'],
    ['A label (unclosed and the remaining meaning.', 'A label (unclosed and the remaining meaning.'],
    ['(chiefly US, informal)', ''], ['(usage only)', '(usage only)']
  ]) assert.equal(meaningComparisonText(input), expected);
});
test('editorial annotations cannot block otherwise identical glosses while semantic qualifiers are preserved', async () => {
  for (const [word, pos, plain, annotated, labels] of [
    ['carry', 'verb', 'To transport from one place to another.', '(transitive or intransitive, especially US) To transport from one place to another.', ['US', 'especially', 'transitive', 'intransitive']],
    ['bright', 'adjective', 'Having a vivid colour.', '[UK, informal] Having [chiefly US] a vivid colour.', ['UK', 'informal']],
    ['goblet', 'noun', 'A drinking vessel with a foot and stem.', '(countable, especially US) A drinking vessel with a foot and stem.', ['countable', 'US']],
    ['flow', 'verb', 'To move continuously in a stream.', 'To move (intransitive) continuously in a stream.', ['intransitive']]
  ]) {
    const senses = [sense(word, plain, { id: 'a', partOfSpeech: pos }), sense(word, annotated, { id: 'b', labels, partOfSpeech: pos })], before = structuredClone(senses);
    const res = await groupEntrySensesLocally({ word, senses }, { storage: null, encodeDefinitionTexts: async () => assert.fail('No model needed for matching cleaned glosses') });
    assert.equal(res.senses.length, 1, word); assert.deepEqual(res.senses[0].groupedSenses, before); assert.deepEqual(senses, before);
  }
  assert.notEqual(meaningComparisonText('To move (intransitive, of liquids) continuously in a stream.'), meaningComparisonText('To move continuously in a stream.'));
  assert.notEqual(meaningComparisonText('(mathematics) A collection of elements.'), meaningComparisonText('(computing) A collection of elements.'));
});
test('word matching preserves order, repetition, negation and quantities', () => {
  assert.equal(countMatchingMeaningWords(meaningWords('A child gives a coin to a parent.'), meaningWords('A parent gives a coin to a child.')), 6);
  assert.equal(countMatchingMeaningWords(meaningWords('had had'), meaningWords('had')), 1);
  assert.deepEqual(meaningWords('Amounts of 1.5 and 15.'), ['amounts', 'of', '1.5', 'and', '15']);
  assert.equal(meaningEmbeddingText('(adjective) Not real.'), 'not real.');
  for (const [a, b] of [['Allowed to enter.', 'Not allowed to enter.'], ['A group of 3 people.', 'A group of 4 people.'], ['To give money to a child.', 'To give a child to money.']]) assert.equal(areSensesNearDuplicate(sense('probe', a), sense('probe', b)), false);
});
test('all definition embedding anchors exclude editorial annotations and retain semantic qualifiers with versioned pair provenance', async () => {
  const senses = [sense('probe', '(transitive or intransitive, especially US) To produce a result (mathematics).'), sense('probe', 'To produce [UK] a result (mathematics).')];
  let texts;
  const anchors = await embedMeaningAnchors('probe', senses, { encodeDefinitionTexts: async input => { texts = input; return input.map(() => basis(0)); } });
  assert.equal(texts.length, 6); assert.ok(texts.every(t => !/(transitive|intransitive|especially|US|UK|\[)/.test(t)));
  assert.equal(texts[0], 'To produce a result (mathematics).'); assert.equal(texts[2], 'probe (verb): To produce a result (mathematics).');
  const evidence = pairEvidence(senses[0], senses[1], anchors[0], anchors[1]);
  assert.equal(evidence.definitionA, senses[0].definition); assert.equal(evidence.definitionB, senses[1].definition); assert.equal(evidence.comparisonVersion, 'semantic-qualifiers-v2');
});
test('source-backed paraphrases with different wording reach the encoder after removing special-case templates', async () => {
  for (const [word, left, right] of [
    ['goblet', 'A drinking vessel with a foot and stem.', 'a drinking glass with a base and stem'],
    ['thimble', 'As much as fills a thimble (sense 1); a thimbleful.', 'as much as a thimble will hold'],
    ['beech', 'The wood of the beech tree.', 'wood of any of various beech trees; used for flooring and containers and plywood and tool handles'],
    ['elm', 'Wood from an elm tree.', 'hard tough wood of an elm tree; used for e.g. implements and furniture'],
    ['jug', 'To stew in an earthenware jug etc.', 'stew in an earthenware jug'],
    ['spruce', 'The wood of a spruce.', 'light soft moderately strong wood of spruce trees; used especially for timbers and millwork']
  ]) {
    const senses = [left, right].map((d, i) => sense(word, d, { id: String(i), partOfSpeech: word === 'jug' ? 'verb' : 'noun' }));
    let compared = [];
    const res = await groupEntrySensesLocally({ word, senses }, { storage: null, encodeDefinitionTexts: async texts => { compared = texts; return null; } });
    assert.equal(compared.length, 2, word); assert.equal(res.senses.length, 2, word); assert.deepEqual(res.senses.flatMap(s => s.groupedSenses), senses);
  }
});
test('wording rules preserve different materials, restrictions and numerical quantities', () => {
  for (const [a, b] of [
    ['The wood of an elm tree.', 'The wood of a beech tree.'], ['The wood of a spruce.', 'Only the wood of a spruce used for furniture.'],
    ['As much as a cup will hold.', 'Twice as much as a cup will hold.'], ['A drinking glass with a base and stem.', 'A drinking glass without a base and stem.'],
    ['A drinking vessel with a foot and stem.', 'A glass stem with a foot and drinking vessel.']
  ]) assert.equal(areSensesNearDuplicate(sense('probe', a, { partOfSpeech: 'noun' }), sense('probe', b, { partOfSpeech: 'noun' })), false, `${a} / ${b}`);
});
test('offline regrouping retains all of the original yield definitions', async () => {
  const entry = JSON.parse(await readFile(new URL('./fixtures/learner-meaning-consolidation/yield.json', import.meta.url)));
  const res = await consolidateEntrySenses(entry, { storage: null, encodeDefinitionTexts: async () => null });
  assert.equal(res.senseConsolidation.originalCount, 24);
  assert.deepEqual(new Set(res.senses.flatMap(s => s.groupedSenses.map(o => o.id))), new Set(entry.senses.map(s => s.id)));
});
test('Raw preserves dictionary order, exact text, duplicate senses and POS, including filtered historical entries', async () => {
  const defs = ['The activity of imparting and acquiring skills.', 'The result of good social upbringing.', '  An old sense, exactly as supplied.  ', 'The activity of imparting and acquiring skills.'];
  const payload = { word: 'training', entries: [{ partOfSpeech: 'noun', senses: defs.map((definition, i) => ({ definition, tags: i === 2 ? ['obsolete'] : [] })) }, { partOfSpeech: 'verb', senses: [{ definition: 'present participle and gerund of train' }] }] };
  const storage = new MemoryStorage(), entry = await fetchWordDetails('training', { storage, fetchImpl: async () => jsonResponse(payload) });
  assert.deepEqual(entrySensesForMode(entry, 'raw').map(s => s.definition), [...defs, 'present participle and gerund of train']);
  const grouped = await consolidateEntrySenses(entry, { storage, encodeDefinitionTexts: async texts => texts.map((_, i) => basis(i)) });
  assert.equal(grouped.senses.flatMap(s => s.groupedSenses).length, 5);
  assert.ok(grouped.senses.some(s => s.definition === 'The result of good social upbringing.'));
  assert.ok(grouped.senses.every(s => new Set(s.groupedSenses.map(o => o.partOfSpeech)).size === 1));
  assert.deepEqual(entrySensesForMode(await fetchWordDetails('training', { storage, fetchImpl: () => assert.fail('Use dictionary cache') }), 'raw'), entry.rawDictionarySenses);
  const raw = bulkResultToWord({ status: 'ready', data: grouped, meaningMode: 'raw' }, 4);
  assert.equal(raw.partOfSpeech, 'verb'); assert.equal(raw.definition, 'present participle and gerund of train'); assert.equal(raw.groupedSenses.length, 0);
  assert.equal(bulkResultToWord({ status: 'ready', data: grouped, meaningMode: 'raw' }, 2).definition, defs[2]);
});
test('offline grouping keeps different skills and upbringing glosses and parts of speech separate', async () => {
  const res = await consolidateEntrySenses({ word: 'training', senses: [
    { partOfSpeech: 'noun', definition: 'The activity of imparting and acquiring skills.' },
    { partOfSpeech: 'noun', definition: 'The result of good social upbringing.' },
    { partOfSpeech: 'verb', definition: 'present participle and gerund of train' }
  ] }, { storage: new MemoryStorage(), encodeDefinitionTexts: async () => null });
  assert.equal(res.senses.length, 3);
  assert.ok(res.senses.some(s => s.definition === 'The activity of imparting and acquiring skills.'));
  assert.ok(res.senses.some(s => s.definition === 'The result of good social upbringing.'));
  assert.equal(res.senses.find(s => s.partOfSpeech === 'verb').groupedSenses.length, 1);
});
test('AI supplied missing meanings are never presented as raw dictionary definitions', () => {
  assert.deepEqual(entrySensesForMode({ aiGenerated: true, senses: [{ definition: 'A generated suggestion.' }] }, 'raw'), []);
});
