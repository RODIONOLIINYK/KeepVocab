import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchAiWordEntry, fetchWordEntry, wordEntryToWord } from '../js/services/wordEntry.js';
import { enrichEnglishEntry } from '../js/services/englishEnrichment.js';
import { areSensesNearDuplicate, definitionForLearning, exampleForLearning, groupSimilarSenses, improveLearnerExplanation,
  isModernUsageExample, needsLearnerExplanation, sourceDefinitionFingerprint, withLearnerExplanations } from '../js/services/learningDefinitions.js';
import { DEFAULT_GEMINI_TEXT_MODEL, GEMINI_KEY_STORAGE, GEMINI_SETTINGS_STORAGE, GeminiRequestError, generateGeminiContent, getGeminiSettings, isRetryableGeminiError, saveGeminiSettings } from '../js/services/geminiSettings.js';
import { assignExamplesToSenses, hasExampleSenseConflict, sanitizeExistingExamples } from '../js/services/exampleSearch.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { geminiResponse, jsonResponse } from './helpers/testEnv.mjs';

const VALID_IDIOM = { found: true, word: 'break the ice', senses: [{ definition: 'Make people feel more comfortable together.', translation: 'Допомогти людям почуватися невимушено.', partOfSpeech: 'phrase', example: 'We played a game to break the ice.' }] };
const SOURCE = 'The quality or condition of being scrupulously attentive to the minute particulars of a task, especially where accuracy and thoroughness are required.';
const CLEAR = 'Paying close attention to small details so that a job is done carefully and accurately.';
const SENSE = { id: 'kept-id', word: 'meticulous', partOfSpeech: 'adjective', definition: SOURCE, example: 'She is meticulous about spelling.', translation: 'Дуже уважний до деталей.', translationLanguage: 'uk' };
const HISTORICAL = 'I believe, Lady, your Ladyſhip obſerved a young VVoman at Church yeſterday at Even-ſong, vvho vvas dreſt in one of your outlandiſh Garments; I think I have ſeen your Ladyſhip in ſuch a one. Hovvever, in the Country, ſuch Dreſſes are / Rara avis in Terris, nigroq; ſimillima Cycno, / That is, Madam, as much to ſay, / A rare Bird upon the Earth, and very like a black Svvan.';
const aiCount = opts => opts.calls.filter(u => u.includes('generativelanguage')).length;

function enrichFixture(aiResult, { configured = true, dictionaryFound = false, translationLanguage = 'uk' } = {}) {
  const storage = new MemoryStorage(), calls = [];
  storage.setItem('keepvocab_settings', JSON.stringify({ translationLanguage }));
  if (configured) saveGeminiSettings({ apiKey: 'test-key-for-entry-fallback-123456789' }, storage, { silent: true });
  return { storage, calls, fetchImpl: async (url, options) => {
    calls.push(url);
    if (url.includes('generativelanguage.googleapis.com')) {
      const prompt = JSON.parse(options.body).contents[0].parts[0].text;
      assert.match(prompt, /not valid English or you are uncertain/);
      if (translationLanguage === 'uk') assert.match(prompt, /translations must be in Ukrainian \(uk\)/i);
      else assert.doesNotMatch(prompt, /Ukrainian/);
      return geminiResponse(aiResult);
    }
    if (url.includes('api.mymemory.translated.net')) {
      assert.equal(new URL(url).searchParams.get('langpair'), 'en|uk');
      return jsonResponse({ responseStatus: 200, responseData: { translatedText: 'Допомогти людям почуватися невимушено.' } });
    }
    if (dictionaryFound) return jsonResponse({ word: 'break the ice', entries: [{ partOfSpeech: 'phrase', senses: [{ definition: 'Make people feel at ease.', examples: ['We played a game to break the ice.'] }] }] });
    return jsonResponse({}, 404);
  } };
}

function geminiPayloadFixture(payloadForRequest, overrides) {
  const opts = enrichFixture(VALID_IDIOM, overrides), orig = opts.fetchImpl, requests = [];
  opts.fetchImpl = async (url, req) => {
    if (!url.includes('generativelanguage')) return orig(url, req);
    opts.calls.push(url); requests.push(JSON.parse(req.body));
    return jsonResponse(payloadForRequest(requests.length, requests.at(-1)));
  };
  return { ...opts, requests };
}

function learnerFixture(rewrite = item => ({ definition: CLEAR, example: item.example || 'She was meticulous when checking every figure.', usageNote: '' })) {
  const storage = new MemoryStorage(), calls = [];
  saveGeminiSettings({ apiKey: 'fake-key-for-learner-explanations-tests' }, storage, { silent: true });
  return { storage, calls, fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body), prompt = body.contents[0].parts[0].text;
    const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\nSenses: ') + 9));
    calls.push({ url, body, items });
    return geminiResponse({ senses: items.flatMap(item => { const r = rewrite(item); return r === null ? [] : [{ id: item.id, sourceFingerprint: item.sourceFingerprint, meaningPreserved: true, ...r }]; }) });
  } };
}

test('Gemini settings, concurrent request deduplication, retryability, thought filtering, truncation, and disabled keys', async () => {
  const storage = new MemoryStorage();
  const saved = saveGeminiSettings({ apiKey: 'AIza-example-device-key-123456789', textModel: 'gemini-3.1-flash-lite' }, storage);
  assert.deepEqual([saved.apiKey, getGeminiSettings(storage).textModel], ['AIza-example-device-key-123456789', 'gemini-3.1-flash-lite']);
  assert.ok(storage.getItem(GEMINI_KEY_STORAGE) && storage.getItem(GEMINI_SETTINGS_STORAGE));
  const defaults = getGeminiSettings(new MemoryStorage());
  assert.deepEqual([defaults.enabled, defaults.textModel], [false, DEFAULT_GEMINI_TEXT_MODEL]);

  const settings = { apiKey: 'AIza-example-device-key-123456789', textModel: 'gemini-test' };
  let calls = 0;
  const fetchImpl = async () => (++calls, await new Promise(r => setTimeout(r, 5)), geminiResponse('shared result'));
  assert.deepEqual(await Promise.all([generateGeminiContent('same prompt', { settings, fetchImpl }), generateGeminiContent('same prompt', { settings, fetchImpl })]), ['shared result', 'shared result']);
  assert.equal(calls, 1); await generateGeminiContent('same prompt', { settings, fetchImpl }); assert.equal(calls, 2);
  assert.deepEqual([429, 503, 401, 400].map(s => isRetryableGeminiError(new GeminiRequestError('err', s))), [true, true, false, false]);
  assert.deepEqual(await generateGeminiContent('Return JSON.', { json: true, settings: { apiKey: 'test-key', textModel: 'gemini-test' },
    fetchImpl: async () => jsonResponse({ candidates: [{ content: { parts: [{ thought: true, text: 'Check the term before answering.' }, { text: '```JSON\n{"found":' }, { text: 'true}\n```' }] }, finishReason: 'STOP' }] }) }), { found: true });
  for (const parts of [[], [{ text: '{"found":true' }]]) await assert.rejects(generateGeminiContent('Return JSON.', { json: true, settings: { apiKey: 'test-key', textModel: 'gemini-test' }, fetchImpl: async () => jsonResponse({ candidates: [{ content: { parts }, finishReason: 'MAX_TOKENS' }] }) }), { code: 'MAX_TOKENS' });
  const ws = new MemoryStorage(); ws.setItem(GEMINI_KEY_STORAGE, '   '); assert.equal(getGeminiSettings(ws).enabled, false);
  let disabledCalls = 0;
  await assert.rejects(generateGeminiContent('Return JSON.', { settings: { apiKey: 'test-key', enabled: false }, fetchImpl: async () => { disabledCalls += 1; } }), /disabled/i);
  assert.equal(disabledCalls, 0);
});

test('English AI fallback caches suggestions, groups duplicates, avoids extra clarity passes, and handles apostrophes', async () => {
  const opts = enrichFixture(VALID_IDIOM);
  const entry = await fetchWordEntry(' Break the ice ', 'english', opts);
  const word = wordEntryToWord(entry);
  assert.deepEqual([entry.aiGenerated, entry.senses[0].definition, word.word, word.translation, word.translationLanguage],
    [true, VALID_IDIOM.senses[0].definition, 'break the ice', VALID_IDIOM.senses[0].translation, 'uk']);
  assert.deepEqual(await fetchWordEntry('break the ice', 'english', opts), entry);
  assert.equal(aiCount(opts), 1);

  const noSecondPass = enrichFixture({ ...VALID_IDIOM, senses: [{ ...VALID_IDIOM.senses[0], definition: 'The state or quality of being at ease in company.' }] });
  assert.equal((await fetchWordEntry('break the ice', 'english', noSecondPass)).aiGenerated, true);
  assert.equal(aiCount(noSecondPass), 1);

  const s1 = { ...VALID_IDIOM.senses[0], definition: 'Make people feel comfortable together.' }, s2 = { ...s1, definition: 'Make people feel comfortable together!' };
  const groupedOpts = enrichFixture({ ...VALID_IDIOM, senses: [s1, s2] });
  const grouped = await fetchWordEntry('break the ice', 'english', groupedOpts);
  assert.deepEqual([grouped.senses.length, grouped.senses[0].sourceDefinitions, aiCount(groupedOpts)], [1, [s1.definition, s2.definition], 1]);

  for (const [term, returnedWord] of [["DON’T HOLD BACK", "don't hold back"], ["don't hold back", 'don’t hold back']]) {
    const ap = await fetchWordEntry(term, 'english', enrichFixture({ found: true, word: returnedWord, senses: [{ partOfSpeech: 'phrase', definition: 'Do not restrain yourself.', example: "Don't hold back when you speak." }] }, { translationLanguage: 'en' }));
    assert.deepEqual([ap.word, ap.aiGenerated], [term.toLowerCase(), true]);
  }
});

test('Gemini typo correction validates metadata, transpositions, and exact-term isolation', async () => {
  const corrected = { found: true, word: 'measures', correctedFrom: 'mesures', senses: [{ partOfSpeech: 'noun', definition: 'Actions taken to achieve a goal or deal with a problem.', example: 'These safety measures protect the workers.' }] };
  const opts = enrichFixture(corrected, { translationLanguage: 'en' }), orig = opts.fetchImpl;
  let prompt = '';
  opts.fetchImpl = async (url, req) => (url.includes('generativelanguage') && (prompt = JSON.parse(req.body).contents[0].parts[0].text), orig(url, req));
  const entry = await fetchWordEntry(' Mesures ', 'english', opts);
  assert.deepEqual([entry.aiGenerated, entry.word, entry.lemma, entry.correctedFrom, entry.senses[0].example, wordEntryToWord(entry).word],
    [true, 'measures', 'measures', 'mesures', corrected.senses[0].example, 'measures']);
  for (const re of [/dictionary did not find this term/, /mesures can be corrected to measures/, /Term: "mesures"/]) assert.match(prompt, re);
  assert.deepEqual(await fetchWordEntry('mesures', 'english', opts), entry);
  assert.equal(aiCount(opts), 1);
  assert.equal(Object.values(JSON.parse(opts.storage.getItem('keepvocab_english_ai_entry_cache_v2')))[0].data.correctedFrom, 'mesures');

  const rec = await fetchWordEntry('recieve', 'english', enrichFixture({ found: true, word: 'receive', correctedFrom: 'recieve', senses: [{ partOfSpeech: 'verb', definition: 'Be given something.', example: 'You will receive the parcel tomorrow.' }] }, { translationLanguage: 'en' }));
  assert.deepEqual([rec.word, rec.correctedFrom], ['receive', 'recieve']);
  const exact = await fetchWordEntry('measures', 'english', enrichFixture({ found: true, word: 'measures', senses: [{ partOfSpeech: 'verb', definition: 'Finds the size, amount, or degree of something.', example: 'She measures the table before buying a cloth.' }] }, { translationLanguage: 'en' }));
  assert.deepEqual([exact.word, exact.correctedFrom], ['measures', undefined]);

  for (const [term, res] of [['mesures', { word: 'measures' }], ['mesures', { word: 'measures', correctedFrom: 'another input' }], ['zzzzzzz', { word: 'banana', correctedFrom: 'zzzzzzz' }], ['bonjour', { word: 'hello', correctedFrom: 'bonjour' }], ['nonsense', { word: 'no sense', correctedFrom: 'nonsense' }]]) {
    const bad = enrichFixture({ ...VALID_IDIOM, ...res }, { translationLanguage: 'en' });
    await assert.rejects(fetchWordEntry(term, 'english', bad), { code: 'BAD_RESPONSE' });
    assert.deepEqual([aiCount(bad), bad.storage.getItem('keepvocab_english_ai_entry_cache_v2')], [1, null]);
  }
  const exactIso = enrichFixture({ ...VALID_IDIOM, word: 'measures', correctedFrom: 'mesures' }, { translationLanguage: 'en' });
  assert.equal((await fetchWordEntry('mesures', 'english', exactIso)).word, 'measures');
  await assert.rejects(enrichEnglishEntry('mesures', exactIso), { code: 'BAD_RESPONSE' });
  assert.equal(aiCount(exactIso), 2);
});

test('Gemini fallback handles thought summaries, single truncation retry, errors, guards, cache modes, and explicit Ask Gemini', async () => {
  const thought = geminiPayloadFixture(() => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'This is an established idiom.' }, { text: JSON.stringify(VALID_IDIOM) }] } }] }));
  const tEntry = await fetchWordEntry('BREAK THE ICE', 'english', thought);
  assert.deepEqual([tEntry.word, tEntry.aiGenerated, tEntry.senses[0].translation, thought.requests.length], ['break the ice', true, VALID_IDIOM.senses[0].translation, 1]);
  assert.deepEqual(thought.requests[0].generationConfig.responseSchema.required, ['found', 'senses']);

  const retry = geminiPayloadFixture(n => ({ candidates: [{ finishReason: n === 1 ? 'MAX_TOKENS' : 'STOP', content: { parts: [{ text: n === 1 ? '{"found":true,"word":"break the ice","senses":[' : JSON.stringify(VALID_IDIOM) }] } }] }));
  assert.equal((await fetchWordEntry('break the ice', 'english', retry)).aiGenerated, true);
  assert.equal(retry.requests.length, 2);
  assert.ok(retry.requests[0].generationConfig.maxOutputTokens >= 2048 && retry.requests[1].generationConfig.maxOutputTokens > retry.requests[0].generationConfig.maxOutputTokens);
  assert.deepEqual(retry.requests[0].generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
  assert.equal(Object.values(JSON.parse(retry.storage.getItem('keepvocab_english_ai_entry_cache_v2')))[0].data.word, 'break the ice');

  const persistTrunc = geminiPayloadFixture(() => ({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }));
  await assert.rejects(fetchWordEntry('break the ice', 'english', persistTrunc), { code: 'MAX_TOKENS' });
  assert.deepEqual([persistTrunc.requests.length, persistTrunc.storage.getItem('keepvocab_english_ai_entry_cache_v2')], [2, null]);

  const timeout = enrichFixture(VALID_IDIOM), tOrig = timeout.fetchImpl;
  timeout.fetchImpl = async (url, req) => url.includes('generativelanguage') ? tOrig(url, req) : (timeout.calls.push(url), Promise.reject(Object.assign(new Error('Timed out.'), { name: 'AbortError' })));
  await assert.rejects(fetchWordEntry('break the ice', 'english', timeout), { code: 'NETWORK' });
  assert.equal(aiCount(timeout), 0);

  const blankKey = enrichFixture(VALID_IDIOM); blankKey.storage.setItem(GEMINI_KEY_STORAGE, '   ');
  for (const o of [blankKey, { ...enrichFixture(VALID_IDIOM), settings: { enabled: false } }]) {
    await assert.rejects(fetchWordEntry('break the ice', 'english', o), { code: 'NOT_FOUND' });
    assert.equal(aiCount(o), 0);
  }
  const aborted = enrichFixture(VALID_IDIOM), ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(fetchWordEntry('break the ice', 'english', { ...aborted, signal: ctrl.signal }), { name: 'AbortError' });
  assert.equal(aborted.calls.length, 0);

  const badJson = geminiPayloadFixture(() => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{invalid JSON}' }] } }] }));
  await assert.rejects(fetchWordEntry('break the ice', 'english', badJson), /invalid structured response/i);
  assert.equal(badJson.requests.length, 1);
  for (const status of [401, 403, 429]) {
    const o = enrichFixture(VALID_IDIOM), orig = o.fetchImpl; let reqs = 0;
    o.fetchImpl = async (url, req) => !url.includes('generativelanguage') ? orig(url, req) : (++reqs, jsonResponse({ error: { message: 'Provider unavailable.' } }, status));
    await assert.rejects(fetchWordEntry('break the ice', 'english', o), { status });
    assert.equal(reqs, 1);
  }

  const dictHit = enrichFixture(VALID_IDIOM, { dictionaryFound: true });
  const hit = await fetchWordEntry('break the ice', 'english', dictHit);
  assert.deepEqual([hit.aiGenerated, dictHit.calls.length, aiCount(dictHit), hit.senses[0].translation], [undefined, 2, 0, VALID_IDIOM.senses[0].translation]);

  const cachedUk = enrichFixture(VALID_IDIOM);
  cachedUk.storage.setItem('keepvocab_dictionary_cache_v5', JSON.stringify({ 'break the ice': { cachedAt: Date.now(), data: {
    word: 'break the ice', source: 'dictionary', senses: [{ definition: 'Make people feel at ease.', translation: 'Make people feel at ease.', example: 'We played a game to break the ice.' }]
  } } }));
  const bf = await fetchWordEntry('break the ice', 'english', cachedUk);
  assert.deepEqual([bf.source, bf.senses[0].definition, bf.senses[0].translation, bf.translationLanguage, cachedUk.calls.length],
    ['cache', 'Make people feel at ease.', VALID_IDIOM.senses[0].translation, 'uk', 1]);
  assert.match(cachedUk.calls[0], /api\.mymemory\.translated\.net/);

  const defEn = enrichFixture(VALID_IDIOM, { dictionaryFound: true, translationLanguage: 'en' }); defEn.storage.removeItem('keepvocab_settings');
  const enHit = await fetchWordEntry('break the ice', 'english', defEn);
  assert.deepEqual([defEn.calls.length, enHit.translation, enHit.translationLanguage], [1, enHit.definition, 'en']);

  const enOnly = { ...VALID_IDIOM, senses: VALID_IDIOM.senses.map(({ translation, ...s }) => s) };
  const sep = enrichFixture(enOnly, { translationLanguage: 'en' });
  const first = await fetchWordEntry('break the ice', 'english', sep);
  assert.deepEqual([first.translation, first.translationLanguage, sep.calls.some(u => u.includes('api.mymemory'))], [first.definition, 'en', false]);
  sep.storage.setItem('keepvocab_settings', JSON.stringify({ translationLanguage: 'uk' }));
  const second = await fetchWordEntry('break the ice', 'english', { ...sep, translationLanguage: 'uk', fetchImpl: async (url, req) => {
    if (!url.includes('generativelanguage')) return sep.fetchImpl(url, req);
    sep.calls.push(url); assert.match(JSON.parse(req.body).contents[0].parts[0].text, /Ukrainian \(uk\)/); return geminiResponse(enOnly);
  } });
  assert.deepEqual([second.translation, second.translationLanguage, aiCount(sep)], [VALID_IDIOM.senses[0].translation, 'uk', 2]);

  const inv = enrichFixture(VALID_IDIOM);
  await assert.rejects(fetchWordEntry('<script>', 'english', inv), { code: 'INVALID_WORD' });
  assert.equal(inv.calls.length, 0);
  const uncfg = enrichFixture(VALID_IDIOM, { configured: false });
  await assert.rejects(fetchWordEntry('break the ice', 'english', uncfg), { code: 'NOT_FOUND' });
  assert.equal(uncfg.calls.length, 2);
  const unknown = enrichFixture({ found: false, senses: [] });
  await assert.rejects(fetchWordEntry('nonsensicalwordxyz', 'english', unknown), { code: 'NOT_FOUND' });
  assert.equal(unknown.storage.getItem('keepvocab_english_ai_entry_cache_v2'), null);

  for (const res of [{ found: true, word: 'break the ice', senses: [] }, { ...VALID_IDIOM, word: 'ice' }, { senses: VALID_IDIOM.senses }, { found: true, word: 'break the ice', senses: [null, { definition: ' ' }] }]) {
    await assert.rejects(fetchWordEntry('break the ice', 'english', enrichFixture(res)), { code: 'BAD_RESPONSE' });
  }
  const explicit = enrichFixture(VALID_IDIOM, { dictionaryFound: true });
  const a1 = await fetchAiWordEntry('break the ice', 'english', explicit), a2 = await fetchAiWordEntry('break the ice', 'english', explicit);
  assert.equal(a1.aiGenerated, true);
  assert.deepEqual(a2, a1);
  assert.ok(explicit.calls.length === 2 && explicit.calls.every(u => u.includes('generativelanguage.googleapis.com')));
  const noKey = enrichFixture(VALID_IDIOM, { configured: false });
  await assert.rejects(fetchAiWordEntry('break the ice', 'english', noKey), { code: 'AI_NOT_CONFIGURED' });
  assert.equal(noKey.calls.length, 0);
});

test('learner explanations rewrite difficult wording, cache by exact source/POS/model, and handle examples & manual wording', async () => {
  const original = { word: SENSE.word, audioUrl: 'audio.mp3', senses: [SENSE] }, before = structuredClone(original), opts = learnerFixture();
  const res = await withLearnerExplanations(original, opts), learned = res.senses[0];
  assert.deepEqual([learned.definition, learned.sourceDefinition, learned.sourceFingerprint, learned.id, learned.example, learned.translation, learned.conciseDefinition, res.audioUrl],
    [CLEAR, SOURCE, sourceDefinitionFingerprint(SENSE), SENSE.id, SENSE.example, SENSE.translation, undefined, 'audio.mp3']);
  assert.equal(definitionForLearning({ ...learned, conciseDefinition: 'obsolete clue' }), CLEAR);
  assert.deepEqual(original, before);
  assert.equal(opts.calls.length, 1);
  assert.match(opts.calls[0].body.contents[0].parts[0].text, /Clarity matters more than brevity/);
  assert.equal(opts.calls[0].body.generationConfig.responseSchema.properties.senses.items.properties.situation, undefined);
  assert.ok(opts.calls[0].body.generationConfig.maxOutputTokens < 3072);

  const clear = { word: 'careful', definition: 'Paying attention so that you avoid mistakes.', example: 'She was careful when crossing the road.' }, noReq = learnerFixture();
  assert.deepEqual([needsLearnerExplanation(clear), (await withLearnerExplanations({ senses: [clear] }, noReq)).definition, noReq.calls.length], [false, clear.definition, 0]);
  assert.equal(needsLearnerExplanation({ word: 'transformation', definition: 'An ontological physicochemical transmutation.' }), true);
  assert.equal(needsLearnerExplanation({ word: 'meticulous', definition: 'Meticulous attention to details.' }), true);

  const longDef = 'The condition of being authorised to act only for a child under 18, not for an adult, unless a court has expressly given permission.';
  const longClear = 'A person who is allowed to make decisions only for a child under 18, not for an adult, unless a court has specifically given permission to do so.';
  const guard = { word: 'guardian', partOfSpeech: 'noun', definition: longDef, example: 'Her guardian signed the school permission form.' };
  const longRes = await withLearnerExplanations({ senses: [guard] }, learnerFixture(() => ({ definition: longClear, example: guard.example, usageNote: 'Used for a legal responsibility.' })));
  assert.ok(longRes.definition.split(/\s+/).length > 18);
  assert.deepEqual([longRes.definition, longRes.usageNote], [longClear, 'Used for a legal responsibility.']);

  const restarted = new MemoryStorage();
  for (const [k, v] of opts.storage.values) restarted.setItem(k, v);
  assert.equal((await withLearnerExplanations({ senses: [SENSE] }, { storage: restarted, fetchImpl: async () => assert.fail('Use exact source cache') })).definition, CLEAR);
  await withLearnerExplanations({ senses: [{ ...SENSE, definition: `${SOURCE} Further source detail.` }] }, opts);
  await withLearnerExplanations({ senses: [{ ...SENSE, partOfSpeech: 'noun' }] }, opts);
  await withLearnerExplanations({ senses: [SENSE] }, { ...opts, model: 'another-model' });
  assert.equal(opts.calls.length, 4);

  const histItem = { word: 'outlandish', partOfSpeech: 'adjective', definition: 'Appearing to be foreign; strange, unfamiliar.', example: HISTORICAL };
  const exOpts = learnerFixture(row => ({ definition: row.currentDefinition, example: 'The unfamiliar clothes looked outlandish to the visitors.', usageNote: 'This selected sense describes something that seems foreign or unfamiliar.' }));
  const optional = await withLearnerExplanations({ senses: [histItem] }, exOpts);
  assert.deepEqual([optional.example, optional.needsExample, exOpts.calls.length], ['', true, 0]);
  const generated = await withLearnerExplanations({ senses: [histItem] }, { ...exOpts, generateMissingExamples: true });
  assert.deepEqual([generated.definition, generated.example, generated.needsExample, generated.sourceDefinition, exampleForLearning(histItem), isModernUsageExample(histItem, HISTORICAL), exOpts.calls.length],
    [histItem.definition, 'The unfamiliar clothes looked outlandish to the visitors.', false, histItem.definition, '', false, 1]);

  const badEx = learnerFixture(row => ({ definition: row.currentDefinition, example: HISTORICAL }));
  const honest = await withLearnerExplanations({ senses: [histItem] }, { ...badEx, generateMissingExamples: true });
  assert.deepEqual([honest.example, honest.needsExample, honest.definition], ['', true, histItem.definition]);
  await assert.rejects(improveLearnerExplanation(histItem, badEx), { code: 'EXPLANATION_UNAVAILABLE' });

  const manOpts = learnerFixture(row => ({ definition: row.currentDefinition, example: 'She was meticulous when checking the figures.', usageNote: '' }));
  const manual = { ...SENSE, explanationSource: 'manual', example: '' };
  assert.deepEqual([(await withLearnerExplanations({ senses: [manual] }, manOpts)).needsExample, manOpts.calls.length], [true, 0]);
  const manRep = await withLearnerExplanations({ senses: [manual] }, { ...manOpts, generateMissingExamples: true });
  assert.deepEqual([manRep.definition, manRep.explanationSource, manRep.needsExample, manOpts.calls[0].items[0].retainDefinition], [SOURCE, 'manual', false, true]);
  await withLearnerExplanations({ senses: [{ ...manual, example: SENSE.example }] }, manOpts);
  assert.equal(manOpts.calls.length, 1);
  const own = { ...manual, definition: 'Of or pertaining to careful checking.', example: SENSE.example };
  assert.equal((await withLearnerExplanations({ senses: [own] }, manOpts)).definition, own.definition);
});

test('learner explanation validation, batching, grouping, guards, quota stop, and explicit support retries', async () => {
  const bank = { word: 'bank', partOfSpeech: 'noun', definition: 'The condition of being a financial institution that only accepts deposits, not loans.', example: 'The bank accepted her deposit.' };
  const ok = { definition: 'A place that only keeps deposited money, not one that gives loans.', example: bank.example };
  for (const invalid of [
    { ...ok, sourceFingerprint: 'different-source' }, { ...ok, meaningPreserved: false },
    { ...ok, definition: 'A bank that accepts deposits.' }, { ...ok, definition: 'An ontological financial establishment.' },
    { ...ok, definition: 'A place that accepts deposits.' }, { ...ok, example: 'They picnicked by the river bank.' },
    { ...ok, example: 'This word is very important.' }, { ...ok, definition: { text: 'bad' } }
  ]) {
    const res = await withLearnerExplanations({ senses: [bank] }, learnerFixture(() => invalid));
    assert.deepEqual([res.definition, res.sourceDefinition], [bank.definition, bank.definition]);
  }

  const orig27 = Array.from({ length: 27 }, (_, i) => ({ ...SENSE, id: `saved-${i}`, word: `term${i}`, definition: `${SOURCE} ${i}` }));
  const batchOpts = learnerFixture(row => Number(row.id) === 13 ? null : ({ definition: `Only the ${row.sourceDefinition.match(/\d+$/)[0]} details must be checked with care.`, example: `They checked term${row.sourceDefinition.match(/\d+$/)[0]} with great care.` }));
  const batched = await withLearnerExplanations({ senses: orig27 }, { ...batchOpts, force: true });
  assert.deepEqual(batchOpts.calls.map(c => c.items.length), [12, 12, 1, 3]);
  assert.deepEqual(batched.senses.map(i => i.id), orig27.map(i => i.id));
  assert.equal(batched.senses[13].definition, orig27[13].definition);
  assert.notEqual(batched.senses[0].definition, orig27[0].definition);

  const left = { id: 'old-1', partOfSpeech: 'adjective', definition: 'Appearing to be foreign; strange, unfamiliar.' };
  const right = { id: 'old-2', partOfSpeech: 'adjective', definition: '(UK) Appearing to be foreign, strange, unfamiliar.' };
  assert.equal(areSensesNearDuplicate(left, right), true);
  const groups = groupSimilarSenses([left, right, { id: 'modern', partOfSpeech: 'adjective', definition: 'Very unusual or strange.', labels: ['informal'] }]);
  assert.deepEqual([groups.length, groups[0].mergedSenseIds, groups[0].sourceDefinitions], [2, ['old-1', 'old-2'], [left.definition, right.definition]]);
  for (const [a, b] of [
    [{ partOfSpeech: 'noun', definition: 'Land beside a river.' }, { partOfSpeech: 'noun', definition: 'A place that keeps and lends money.' }],
    [{ ...left, word: 'outlandish' }, { ...right, word: 'foreign' }], [left, { ...right, partOfSpeech: 'noun' }],
    [{ partOfSpeech: 'adjective', definition: 'Only used for people.' }, { partOfSpeech: 'adjective', definition: 'Used for people.' }]
  ]) assert.equal(areSensesNearDuplicate(a, b), false);

  const guardOpts = learnerFixture();
  for (const s of [{ storage: new MemoryStorage() }, { ...guardOpts, settings: { enabled: false } }]) {
    assert.equal((await withLearnerExplanations({ senses: [SENSE] }, { ...s, fetchImpl: async () => assert.fail('No request') })).definition, SOURCE);
  }
  await assert.rejects(improveLearnerExplanation(SENSE, { storage: new MemoryStorage() }), { code: 'AI_NOT_CONFIGURED' });
  const ctrl = new AbortController(); ctrl.abort();
  assert.deepEqual([(await withLearnerExplanations({ senses: [SENSE] }, { ...guardOpts, signal: ctrl.signal })).definition, guardOpts.calls.length], [SOURCE, 0]);

  const orig28 = Array.from({ length: 28 }, (_, i) => ({ ...SENSE, id: `saved-${i}`, word: `term${i}` }));
  let quotaCalls = 0;
  const quotaRes = await withLearnerExplanations({ senses: orig28 }, { ...learnerFixture(), fetchImpl: async () => (++quotaCalls, jsonResponse({ error: { message: 'Quota exhausted.' } }, 429)) });
  assert.ok(quotaCalls === 1 && quotaRes.explanationFailures.length === 28 && quotaRes.senses.every(i => i.definition === SOURCE));

  const restrain = { id: 'restrain', word: 'restrain', partOfSpeech: 'verb', definition: "To keep one's feelings or behaviour under control.", example: '' };
  const impOpts = learnerFixture(() => ({ definition: 'To stop yourself from showing a feeling or doing something you want to do.', example: 'She restrained her anger and replied calmly.',
    usageNote: 'Restrain yourself from doing something.', situation: 'Someone insults you. You want to shout, but choose to stay calm.',
    exampleExplanation: 'She feels angry but controls her reaction instead of shouting.', contrast: 'Prevent focuses on stopping an event from happening.' }));
  const imp = await improveLearnerExplanation(restrain, impOpts);
  assert.ok(imp.meaningSupport.exampleExplanation.includes('reaction'));
  assert.deepEqual([imp.sourceDefinition, impOpts.calls.length], [restrain.definition, 1]);
  assert.deepEqual(impOpts.calls[0].body.generationConfig.responseSchema.properties.senses.items.properties.id.enum, ['0']);
  assert.ok(impOpts.calls[0].body.generationConfig.responseSchema.properties.senses.items.required.includes('exampleExplanation'));
  assert.equal((await improveLearnerExplanation(restrain, { storage: impOpts.storage, fetchImpl: async () => assert.fail('Reuse complete cached help') })).meaningSupport.exampleExplanation, imp.meaningSupport.exampleExplanation);
  assert.equal((await improveLearnerExplanation(imp, { storage: new MemoryStorage(), fetchImpl: async () => assert.fail('Saved help is available offline') })).meaningSupport.exampleExplanation, imp.meaningSupport.exampleExplanation);

  let attempts = 0;
  const shortR = { id: 'restrain', word: 'restrain', definition: 'To control a feeling.', partOfSpeech: 'verb' };
  const retryImp = learnerFixture(() => ++attempts === 1
    ? { definition: 'To keep an emotion under control.', example: 'She restrained her anger.' }
    : { definition: 'To keep an emotion under control.', example: 'She restrained her anger.', situation: 'You feel angry but choose to stay calm.', exampleExplanation: 'She controls the anger instead of showing it.' });
  const retried = await improveLearnerExplanation(shortR, retryImp);
  assert.ok(attempts === 2 && retried.meaningSupport);
  const fail = await withLearnerExplanations({ senses: [shortR] }, { ...retryImp, refresh: true, force: true, requireSupport: true, fetchImpl: async () => jsonResponse({ error: { message: 'Quota exhausted.' } }, 429) });
  assert.deepEqual([fail.definition, fail.explanationFailures[0].code], [shortR.definition, 'API_429']);
  assert.match(fail.explanationFailures[0].message, /Quota exhausted/);

  assert.equal(needsLearnerExplanation({ word: 'restrain', definition: 'To exercise restraint.' }), true);
  assert.equal(needsLearnerExplanation({ word: 'meticulous', definition: 'Showing meticulousness.' }), true);
  const circ = learnerFixture(() => ({ definition: 'To exercise restraint.', example: 'She restrained her anger.', situation: 'You are angry but stay calm.', exampleExplanation: 'She keeps the anger under control.' }));
  await assert.rejects(improveLearnerExplanation({ word: 'restrain', definition: 'To control a feeling.' }, circ), { code: 'EXPLANATION_UNAVAILABLE' });
  assert.equal(circ.calls.length, 2);
});

test('example search assigns separate meanings, rejects profanity/short/contradictory quotes, and preserves safe user examples', () => {
  const assigned = assignExamplesToSenses('bank', [{ definition: 'A financial institution that holds money.', synonyms: ['lender'] }, { definition: 'The land beside a river.', synonyms: ['shore'] }],
    [{ id: 11, text: 'She deposited her money at the bank.', owner: 'Alice', license: 'CC BY 2.0' }, { id: 12, text: 'We rested on the river bank.', owner: 'Bob', license: 'CC BY 2.0' }]);
  assert.match(assigned[0].example, /money/i); assert.match(assigned[1].example, /river/i);
  assert.equal(assigned[0].exampleSourceUrl, 'https://tatoeba.org/en/sentences/show/11'); assert.match(assigned[0].exampleAttribution, /Tatoeba/);
  const [clean] = assignExamplesToSenses('idiot', [{ definition: 'A foolish person.' }], [{ id: 1, text: 'Idiot!' }, { id: 2, text: 'That fucking idiot ruined it.' }, { id: 3, text: 'Calling another person an idiot rarely helps.' }]);
  assert.equal(clean.example, 'Calling another person an idiot rarely helps.');
  const conflict = { definition: 'To slow the tempo or meter, e.g. for a dramatic or stately passage.', example: 'Augmented reality enables the user to interact with the real world superimposed by virtual objects.', exampleSourceUrl: 'https://example.test/bad' };
  assert.equal(hasExampleSenseConflict('augment', conflict), true);
  const [repaired] = sanitizeExistingExamples('augment', [conflict]);
  assert.match(repaired.example, /composer.*theme.*slower.*passage/i);
  assert.deepEqual([repaired.exampleAttribution, repaired.exampleSourceUrl], ['KeepVocab sense-checked example', '']);
  assert.deepEqual(assignExamplesToSenses('augment', [{ definition: 'To increase or make larger.' }, { definition: 'To slow the tempo or meter in a musical passage.' }], [{ id: 1, text: 'Augmented reality overlays virtual objects on the real world.' }]).map(s => s.example || ''), ['', '']);
  const userSense = { definition: 'To increase or make larger.', example: 'This extra evidence made our understanding much stronger.' };
  assert.deepEqual([hasExampleSenseConflict('augment', userSense), sanitizeExistingExamples('augment', [userSense])[0].example], [false, userSense.example]);
});
