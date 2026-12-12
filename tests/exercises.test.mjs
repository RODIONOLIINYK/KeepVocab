import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContextExercisePrompt, buildLocalContextSet, clozeContextSentence, generateContextExerciseSet } from '../js/services/contextExercises.js';
import { buildLocalSentenceSet, buildSentenceGenerationPrompt, buildSentencePuzzle, canBuildSentenceExercise, chunkSentenceTokens, evaluateSentenceAssembly, generateSentenceBuilderSet } from '../js/services/sentenceBuilder.js';
import { buildDailySession } from '../js/services/dailySession.js';
import { evaluateUseItFallback, evaluateUseItSentence } from '../js/services/useItEvaluation.js';
import { replaceTargetWordForm, sentenceUsesTargetForm, targetWordForms } from '../js/utils/wordForms.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { geminiResponse } from './helpers/testEnv.mjs';

const CONTEXT_WORDS = [
  { id: 'w-1', word: 'malleable', definition: 'Capable of being shaped.', example: 'LEAKED DICTIONARY EXAMPLE ONE' },
  { id: 'w-2', word: 'meager', definition: 'Lacking in quantity or quality.', example: 'LEAKED DICTIONARY EXAMPLE TWO' },
  { id: 'w-3', word: 'adversary', definition: 'An opponent or enemy.', example: 'LEAKED DICTIONARY EXAMPLE THREE' }
];
const CONTEXT_ITEMS = [
  { wordId: 'w-1', sentence: 'The warm clay remained malleable.' },
  { wordId: 'w-2', sentence: 'The meager portion left everyone hungry.' },
  { wordId: 'w-3', sentence: 'She studied her adversary.' }
];
const keyStorage = () => { const s = new MemoryStorage(); s.setItem('keepvocab_gemini_live_key_v1', 'mock-key-for-offline-exercise-tests'); return s; };

test('Context prompts, caching, Ukrainian hints, punctuated phrases, and UI boundaries', async () => {
  const prompt = buildContextExercisePrompt(CONTEXT_WORDS);
  for (const re of [/Capable of being shaped/, /Preferred meaning-hint language: English/, /Do not create a story, passage, dialogue/]) assert.match(prompt, re);
  for (const re of [/LEAKED DICTIONARY EXAMPLE/, /"title"|"scene"/]) assert.doesNotMatch(prompt, re);

  const storage = new MemoryStorage();
  let calls = 0;
  const generated = await generateContextExerciseSet(CONTEXT_WORDS, { storage, generate: async () => (++calls, { items: [
    { wordId: 'w-1', sentence: 'The warm clay remained malleable under her hands.' },
    { wordId: 'w-2', sentence: 'The meager portion left everyone at the table hungry.' },
    { wordId: 'w-3', sentence: 'She studied her adversary before the final match began.' }
  ] }) });
  assert.deepEqual([generated.items.length, clozeContextSentence(generated.items[0].sentence, 'malleable')], [3, 'The warm clay remained _____ under her hands.']);
  await generateContextExerciseSet(CONTEXT_WORDS, { storage, generate: async () => { calls += 1; } });
  assert.equal(calls, 1);

  const phraseWords = [
    { id: 'phrase-1', word: 'Hello!', definition: 'A friendly greeting.', translation: 'Привіт!', translationLanguage: 'uk' },
    { id: 'phrase-2', word: 'Thanks.', definition: 'An expression of gratitude.', translation: 'Дякую.', translationLanguage: 'uk' },
    { id: 'phrase-3', word: 'Please.', definition: 'A polite request.', translation: 'Будь ласка.', translationLanguage: 'uk' }
  ];
  const ukStorage = new MemoryStorage(); ukStorage.setItem('keepvocab_settings', JSON.stringify({ translationLanguage: 'uk' }));
  const ukPrompt = buildContextExercisePrompt(phraseWords, { storage: ukStorage });
  for (const re of [/Create English context-cloze questions/, /Preferred meaning-hint language: Ukrainian/, /Привіт!/]) assert.match(ukPrompt, re);
  const phr = await generateContextExerciseSet(phraseWords, { storage: ukStorage, generate: async () => ({ items: [
    { wordId: 'phrase-1', sentence: 'She said, "Hello!" with a welcoming smile.' },
    { wordId: 'phrase-2', sentence: 'He said, "Thanks." before leaving the station.' },
    { wordId: 'phrase-3', sentence: 'Please, take a seat near the window.' }
  ] }) });
  assert.deepEqual([phr.items.length, clozeContextSentence(phr.items[0].sentence, 'Hello!'), clozeContextSentence(phr.items[1].sentence, 'Thanks.')],
    [3, 'She said, "_____!" with a welcoming smile.', 'He said, "_____." before leaving the station.']);

});

test('Context repair, offline fallback, historical quote rejection, cache invalidation, and storage quota tolerance', async () => {
  const repairPrompts = [];
  const repaired = await generateContextExerciseSet(CONTEXT_WORDS, { storage: new MemoryStorage(), generate: async p => {
    repairPrompts.push(p);
    return repairPrompts.length === 1
      ? { items: [{ wordId: 'w-1', sentence: 'The warm clay remained malleable under her hands.' }, { wordId: 'w-2', sentence: 'This invalid sentence forgot its target.' }] }
      : { items: [{ wordId: 'w-2', sentence: 'The meager portion left everyone hungry.' }, { wordId: 'w-3', sentence: 'She studied her adversary before the match.' }] };
  } });
  assert.deepEqual([repairPrompts.length, repaired.items.length, repaired.items.find(i => i.wordId === 'w-1').sentence], [2, 3, 'The warm clay remained malleable under her hands.']);
  assert.match(repairPrompts[1], /repair request/i);

  const localExamples = ['The metal stayed malleable in the workshop.', 'A meager meal could not satisfy the hikers.', 'The knight watched his adversary enter the arena.'];
  const local = buildLocalContextSet(CONTEXT_WORDS.map((w, i) => ({ ...w, example: localExamples[i] })));
  assert.ok(local.kind === 'local' && local.items.length === 3 && local.items.every(i => i.source === 'saved-example'));

  const historical = 'I believe, Lady, your Ladyſhip obſerved the malleable material which vvas dreſt in outlandiſh Garments.';
  const withHist = CONTEXT_WORDS.map((w, i) => ({ ...w, example: [historical, 'The meager meal left the hikers hungry.', 'She faced her adversary in the final match.'][i] }));
  assert.throws(() => buildLocalContextSet(withHist), /at least 3/);
  let histCalls = 0;
  const cleaned = await generateContextExerciseSet(withHist, { storage: new MemoryStorage(), generate: async () => (++histCalls === 1
    ? { items: [{ wordId: 'w-1', sentence: historical }, { wordId: 'w-2', sentence: withHist[1].example }, { wordId: 'w-3', sentence: withHist[2].example }] }
    : { items: [{ wordId: 'w-1', sentence: 'The warm clay stayed malleable in her hands.' }] }) });
  assert.deepEqual([histCalls, cleaned.items.find(i => i.wordId === 'w-1').sentence], [2, 'The warm clay stayed malleable in her hands.']);
  assert.ok(cleaned.items.every(i => !i.sentence.includes('ſ')));

  const invStorage = new MemoryStorage(); let invCalls = 0;
  const genStatic = async () => (++invCalls, { items: CONTEXT_ITEMS });
  await generateContextExerciseSet(CONTEXT_WORDS, { storage: invStorage, generate: genStatic });
  await generateContextExerciseSet(CONTEXT_WORDS.map(w => ({ ...w, translation: 'Змінене значення' })), { storage: invStorage, generate: genStatic });
  assert.equal(invCalls, 2);

  assert.equal((await generateContextExerciseSet(CONTEXT_WORDS, { storage: { getItem: () => null, setItem: () => { throw new Error('Quota exceeded'); } }, generate: async () => ({ items: CONTEXT_ITEMS }) })).items.length, 3);

  const offStorage = new MemoryStorage();
  const partialWords = [...CONTEXT_WORDS.map((w, i) => ({ ...w, example: CONTEXT_ITEMS[i].sentence })), { id: 'w-4', word: 'vivid', definition: 'Bright and distinct.' }];
  let offCalls = 0; const emptyGen = async () => (++offCalls, { items: [] });
  const firstOff = await generateContextExerciseSet(partialWords, { storage: offStorage, generate: emptyGen });
  const secondOff = await generateContextExerciseSet(partialWords, { storage: offStorage, generate: emptyGen });
  assert.deepEqual([offCalls, firstOff.kind, secondOff.kind, secondOff.skippedWordIds], [2, 'local', 'local', ['w-4']]);
  assert.ok(secondOff.items.every(i => i.source === 'saved-example'));

  const langStorage = new MemoryStorage(), txWords = CONTEXT_WORDS.map(w => ({ ...w, translation: 'Українське значення', translationLanguage: 'uk' })), langPrompts = [];
  const genLang = async p => (langPrompts.push(p), { items: CONTEXT_ITEMS });
  await generateContextExerciseSet(txWords, { storage: langStorage, generate: genLang });
  langStorage.setItem('keepvocab_settings', JSON.stringify({ translationLanguage: 'uk' }));
  await generateContextExerciseSet(txWords, { storage: langStorage, generate: genLang });
  assert.equal(langPrompts.length, 2);
  assert.match(langPrompts[0], /Preferred meaning-hint language: English/);
  assert.doesNotMatch(langPrompts[0], /Українське значення/);
  assert.match(langPrompts[1], /Preferred meaning-hint language: Ukrainian/);
  assert.match(langPrompts[1], /Українське значення/);
});

test('sentence builder chunks phrases, accepts alternate orders, rotates practice modes, and caches AI sets', async () => {
  const candid = { id: 'candid', word: 'candid', partOfSpeech: 'adjective', definition: 'Truthful and straightforward.', example: 'She gave a candid answer during the interview.' };
  assert.deepEqual([canBuildSentenceExercise(candid), canBuildSentenceExercise({ id: 'x', word: 'x', example: 'Too short.' })], [true, false]);
  const puzzle = buildSentencePuzzle(candid, [candid]);
  assert.deepEqual([puzzle.opening, puzzle.targetTokens, puzzle.distractorCount, puzzle.tiles.length], ['She', ['gave', 'a candid answer', 'during the interview'], 0, 3]);
  const evalOpts = { opening: puzzle.opening, acceptedSentences: puzzle.acceptedSentences };
  assert.deepEqual([evaluateSentenceAssembly(puzzle.targetTokens, puzzle.targetTokens, evalOpts).correct, evaluateSentenceAssembly(puzzle.targetTokens, [...puzzle.targetTokens].reverse(), evalOpts).correct], [true, false]);

  const chunks = chunkSentenceTokens(['The', 'quiet', 'student', 'read', 'the', 'old', 'book', 'at', 'home']);
  for (const expected of ['The quiet student', 'the old book', 'at home']) assert.ok(chunks.includes(expected));

  const resilient = { id: 'resilient', word: 'resilient', partOfSpeech: 'adjective', definition: 'Able to recover quickly from difficulties.', example: 'The resilient team recovered quickly after the setback.' };
  const resPuzzle = buildSentencePuzzle(resilient, [resilient]);
  assert.ok(resPuzzle && resPuzzle.opening === '' && resPuzzle.targetTokens.length >= 3 && resPuzzle.targetTokens.length <= 5 && resPuzzle.targetTokens.some(c => c.includes('resilient team')));

  const metic = { id: 'meticulous', word: 'meticulous', partOfSpeech: 'adjective', definition: 'Showing great attention to detail.' };
  const altPuzzle = buildSentencePuzzle(metic, [metic], { sentence: 'The editor checked every meticulous note carefully.', chunks: ['The editor', 'checked', 'every meticulous note', 'carefully'], acceptedSentences: ['The editor carefully checked every meticulous note.'], source: 'ai' });
  const altOpts = { opening: altPuzzle.opening, acceptedSentences: altPuzzle.acceptedSentences };
  assert.deepEqual([altPuzzle.opening, evaluateSentenceAssembly(altPuzzle.targetTokens, ['checked', 'every meticulous note', 'carefully'], altOpts).correct, evaluateSentenceAssembly(altPuzzle.targetTokens, ['carefully', 'checked', 'every meticulous note'], altOpts).correct], ['The editor', true, true]);

  const now = new Date('2026-11-22T12:00:00.000Z');
  const session = buildDailySession([
    { id: 'w1', word: 'candid', definition: 'Truthful and straightforward.', example: 'She gave a candid answer during the interview.', createdAt: '2026-11-10T12:00:00.000Z', nextReviewDate: now.toISOString(), mastery: { recognition: 1, recall: 0.8, context: 0.2, productive: 0, lastExerciseType: 'daily-sentence-builder' } },
    { id: 'w2', word: 'steady', definition: 'Firmly fixed.', example: 'He kept a steady pace up the hill.', createdAt: '2026-11-10T12:00:00.000Z', nextReviewDate: now.toISOString(), mastery: { recognition: 1, recall: 0.8, context: 0.2, productive: 0, lastExerciseType: 'daily-context-cloze' } }
  ], { now });
  assert.notEqual(session.exercises.find(i => i.wordId === 'w1').exerciseType, 'sentence-builder');
  assert.notEqual(session.exercises.find(i => i.wordId === 'w2').exerciseType, 'context-cloze');

  const storage = new MemoryStorage();
  const aiWords = [
    { id: 'w-ai-only', word: 'meticulous', partOfSpeech: 'adjective', definition: 'Showing great attention to detail.' },
    { id: 'w-fallback', word: 'vivid', partOfSpeech: 'adjective', definition: 'Producing clear, powerful images in the mind.', example: 'She painted a vivid scene of the harbor.' }
  ];
  const sbPrompt = buildSentenceGenerationPrompt(aiWords, { storage });
  for (const re of [/meticulous/, /5 to 9 words/, /Do not include distractors/]) assert.match(sbPrompt, re);

  let calls = 0;
  const generate = async () => (++calls === 1 ? { items: [
    { wordId: 'w-ai-only', sentence: 'The editor kept meticulous notes for the review.', chunks: ['The editor', 'kept', 'meticulous notes', 'for the review'], acceptedSentences: [] },
    { wordId: 'w-fallback', sentence: 'Missing target word completely here.' }
  ] } : { items: [] });
  const set = await generateSentenceBuilderSet(aiWords, { storage, generate });
  const aiItem = set.items.find(i => i.wordId === 'w-ai-only'), fbItem = set.items.find(i => i.wordId === 'w-fallback');
  assert.deepEqual([calls, set.kind, set.items.length, aiItem.source, aiItem.chunks, fbItem.source, fbItem.sentence],
    [2, 'mixed', 2, 'ai', ['The editor', 'kept', 'meticulous notes', 'for the review'], 'saved-example', 'She painted a vivid scene of the harbor.']);
  const built = buildSentencePuzzle(aiWords[0], aiWords, { sentence: aiItem.sentence, chunks: aiItem.chunks, acceptedSentences: aiItem.acceptedSentences, source: aiItem.source });
  assert.deepEqual([built.source, built.opening, built.distractorCount, built.tiles.length], ['ai', 'The editor', 0, 3]);
  const cached = await generateSentenceBuilderSet(aiWords, { storage, generate });
  assert.deepEqual([calls, cached.items.length], [2, 2]);
  await generateSentenceBuilderSet(aiWords, { storage, generate, force: true });
  assert.ok(calls >= 3);
  const localOnly = buildLocalSentenceSet(aiWords);
  assert.deepEqual([localOnly.kind, localOnly.items.length, localOnly.items[0].wordId], ['local', 1, 'w-fallback']);
});

test('word forms handle inflections, irregulars, possessives, and Use It evaluation guards & caching', async () => {
  const pest = { word: 'pest', partOfSpeech: 'noun', definition: 'A destructive insect or animal.' };
  const fb = evaluateUseItFallback(pest, 'Pests destroyed the entire crop.');
  assert.deepEqual([fb.used, fb.correct], [true, true]);
  assert.doesNotMatch(fb.feedback, /Include.*pest/i);
  assert.equal(evaluateUseItFallback({ word: 'lush', partOfSpeech: 'noun', definition: 'A person who drinks too much alcohol.' }, "He's a lush.").correct, true);
  assert.equal(evaluateUseItFallback({ word: 'cuddle', partOfSpeech: 'verb', definition: 'Hold someone close affectionately.' }, 'I like cuddling.').correct, true);

  for (const [sent, word, expected] of [
    ['She walked home after work.', { word: 'walk', partOfSpeech: 'verb' }, true], ['They are walking home now.', { word: 'walk', partOfSpeech: 'verb' }, true],
    ['He studies every evening.', { word: 'study', partOfSpeech: 'verb' }, true], ['She ran before breakfast.', { word: 'run', partOfSpeech: 'verb' }, true],
    ['The children played outside.', { word: 'child', partOfSpeech: 'noun' }, true], ['Pesticide use increased.', { word: 'pest', partOfSpeech: 'noun' }, false]
  ]) assert.equal(sentenceUsesTargetForm(sent, word), expected);
  assert.ok(targetWordForms({ word: 'run', partOfSpeech: 'verb' }).includes('ran'));
  assert.equal(replaceTargetWordForm('Several pests attacked the crops.', pest), 'Several ________ attacked the crops.');

  const visit = targetWordForms({ word: 'visit', partOfSpeech: 'verb' });
  assert.ok(visit.includes('visited') && visit.includes('visiting') && !visit.includes('visitted') && !visit.includes('visitting'));
  assert.ok(targetWordForms({ word: 'admit', partOfSpeech: 'verb' }).includes('admitted') && targetWordForms({ word: 'stop', partOfSpeech: 'verb' }).includes('stopped'));
  assert.ok(!targetWordForms({ word: 'go', partOfSpeech: 'verb' }).includes('goed') && !targetWordForms({ word: 'run', partOfSpeech: 'verb' }).includes('runned'));

  const child = { word: 'child', partOfSpeech: 'noun', acceptedForms: ['childhood'] };
  assert.deepEqual([sentenceUsesTargetForm('Her childhood was happy.', child), replaceTargetWordForm('The children’s toys are here.', child), sentenceUsesTargetForm('A child2 account is open.', child)],
    [true, 'The ________ toys are here.', false]);

  const goodJson = { used: true, senseCorrect: true, grammatical: true, natural: true, correct: true, feedback: 'Good sentence.', improvedSentence: '' };
  let prompt = '';
  const walk = { word: 'walk', partOfSpeech: 'verb', definition: 'Move on foot.' };
  const eval1 = await evaluateUseItSentence(walk, 'She walked home after work.', { storage: keyStorage(), fetchImpl: async (_u, opts) => (prompt = JSON.parse(opts.body).contents[0].parts[0].text, geminiResponse(goodJson)) });
  assert.equal(eval1.correct, true);
  for (const re of [/past-tense, participle, gerund/, /never require the exact headword spelling/, /walked/]) assert.match(prompt, re);

  const guarded = await evaluateUseItSentence(pest, 'Pests destroyed the entire crop.', { storage: keyStorage(), fetchImpl: async () => geminiResponse({ used: false, senseCorrect: true, grammatical: true, natural: true, correct: false, feedback: 'Include pest in the sentence.', improvedSentence: '' }) });
  assert.deepEqual([guarded.used, guarded.correct], [true, true]);
  assert.doesNotMatch(guarded.feedback, /include pest/i);

  let called = false;
  const cuddleNoun = { word: 'cuddle', partOfSpeech: 'noun', definition: 'An affectionate embrace.' };
  const crossPos = await evaluateUseItSentence(cuddleNoun, 'She cuddled the sleepy child.', { storage: keyStorage(), fetchImpl: async () => (called = true, geminiResponse({ ...goodJson, feedback: 'The sentence uses the affectionate meaning naturally.' })) });
  assert.ok(called && crossPos.correct && targetWordForms({ word: 'cuddle', partOfSpeech: 'noun' }).includes('cuddled'));

  const offline = await evaluateUseItSentence(cuddleNoun, 'She hugged the sleepy child.', { storage: { getItem: () => null } });
  assert.deepEqual([offline.correct, offline.evaluatedBy], [true, 'local-save']);
  assert.doesNotMatch(offline.feedback, /use .+word|include|exact|form/i);


  let cacheCalls = 0, reqBody = null;
  const cacheOpts = { storage: keyStorage(), fetchImpl: async (_u, req) => (++cacheCalls, reqBody = JSON.parse(req.body), geminiResponse(goodJson)) };
  const firstEval = await evaluateUseItSentence(walk, 'She walked home after work.', cacheOpts);
  const secondEval = await evaluateUseItSentence(walk, '  She   walked home after work. ', cacheOpts);
  assert.deepEqual([cacheCalls, secondEval, reqBody.generationConfig.thinkingConfig, reqBody.generationConfig.maxOutputTokens], [1, firstEval, { thinkingLevel: 'minimal' }, 320]);
});
