import test from 'node:test';
import assert from 'node:assert/strict';
import { DictionaryApiError, fetchWordDetails, translateEnglishText, withUkrainianTranslations } from '../js/services/dictionaryApi.js';
import { backfillLibraryTranslations } from '../js/services/libraryTranslations.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { jsonResponse } from './helpers/testEnv.mjs';

const mm = (translatedText, responseStatus = 200) => jsonResponse({ responseStatus, responseData: { translatedText } });
const wikt = (word, partOfSpeech, senses, extra = {}) => jsonResponse({ word, ...extra, entries: [{ partOfSpeech, senses }] });
const HISTORICAL = 'I believe, Lady, your Ladyſhip obſerved a young VVoman at Church yeſterday at Even-ſong, vvho vvas dreſt in one of your outlandiſh Garments; I think I have ſeen your Ladyſhip in ſuch a one. Hovvever, in the Country, ſuch Dreſſes are / Rara avis in Terris, nigroq; ſimillima Cycno, / That is, Madam, as much to ſay, / A rare Bird upon the Earth, and very like a black Svvan.';
const isDictErr = code => e => e instanceof DictionaryApiError && e.code === code;

function txFixture(count = 1, language = 'uk') {
  const persistence = new DriveSyncService(new MemoryStorage());
  persistence.updateSettings({ translationLanguage: language }, { silent: true });
  const words = persistence.addWords(Array.from({ length: count }, (_, i) => ({
    word: `word${i}`, definition: `English meaning ${i}.`, translation: `English meaning ${i}.`, translationLanguage: 'en',
    example: `I use word${i} every day.`, acceptedForms: [`word${i}`, `word${i}s`], reviewCount: 8, difficulty: 2.1, mastered: false
  })));
  return { persistence, words };
}

test('dictionary lookup returns every sense, audio, examples, synonyms, Wiktionary subsenses, and canonical spelling', async () => {
  const r = await fetchWordDetails(' Ephemeral ', { storage: new MemoryStorage(), fetchImpl: async (url, options) => {
    assert.match(url, /ephemeral$/); assert.equal(options.headers.Accept, 'application/json');
    return jsonResponse([{ word: 'ephemeral', phonetics: [{ text: '/test/', audio: '//audio.example/test.mp3' }], meanings: [
      { partOfSpeech: 'adjective', synonyms: ['brief'], definitions: [{ definition: 'Lasting a very short time.', example: 'An ephemeral trend.', synonyms: ['fleeting'] }, { definition: 'Existing for one day only.' }] },
      { partOfSpeech: 'noun', definitions: [{ definition: 'Something that lasts briefly.' }] }
    ] }]);
  } });
  assert.deepEqual([r.word, r.phonetic, r.audioUrl, r.definition, r.example, r.senses.length, r.senses[2].definition, r.synonyms, r.senses.map(s => s.partOfSpeech)],
    ['ephemeral', '/test/', 'https://audio.example/test.mp3', 'Lasting a very short time.', 'An ephemeral trend.', 3, 'Something that lasts briefly.', ['brief', 'fleeting'], ['adjective', 'adjective', 'noun']]);
  const w = await fetchWordDetails('resilient', { storage: new MemoryStorage(), fetchImpl: async () => jsonResponse({ word: 'resilient', entries: [{
    partOfSpeech: 'adjective', pronunciations: [{ type: 'ipa', text: '/ɹɪˈzɪl.jənt/' }], synonyms: ['strong'],
    senses: [{ definition: 'Returning quickly to normal after damage.', quotes: [{ text: 'The resilient team recovered quickly.' }], subsenses: [{ definition: 'Able to recover from trauma.', examples: ['She remained resilient.'] }] }]
  }] }) });
  assert.deepEqual([w.phonetic, w.example, w.senses.length, w.synonyms], ['/ɹɪˈzɪl.jənt/', 'The resilient team recovered quickly.', 2, ['strong']]);
  const c = await fetchWordDetails('recieve', { storage: new MemoryStorage(), fetchImpl: async url => (assert.match(url, /recieve$/), jsonResponse([{ word: 'receive', meanings: [{ partOfSpeech: 'verb', definitions: [{ definition: 'To be given something.' }] }] }])) });
  assert.deepEqual([c.word, c.correctedFrom], ['receive', 'recieve']);
});

test('dictionary errors, Datamuse fallback, unrelated spelling rejections, and network timeouts', async () => {
  await assert.rejects(() => fetchWordDetails('<script>', { storage: null, fetchImpl: async () => null }), isDictErr('INVALID_WORD'));
  await assert.rejects(() => fetchWordDetails('notaword', { storage: null, fetchImpl: async url =>
    url.includes('api.languagetool.org') ? jsonResponse({ matches: [] }) : url.includes('api.datamuse.com') ? jsonResponse([]) : jsonResponse({}, 404)
  }), isDictErr('NOT_FOUND'));
  await assert.rejects(() => fetchWordDetails('zzzzzz', { storage: null, fetchImpl: async url =>
    url.includes('api.languagetool.org') ? jsonResponse({ matches: [{ rule: { issueType: 'misspelling' }, replacements: [{ value: 'banana' }] }] })
      : url.includes('api.datamuse.com') ? jsonResponse([{ word: 'banana' }]) : jsonResponse({}, 404)
  }), isDictErr('NOT_FOUND'));

  const calls = [];
  const fb = await fetchWordDetails('resilient', { storage: new MemoryStorage(), fetchImpl: async url => {
    calls.push(url);
    if (url.includes('freedictionaryapi.com')) return jsonResponse({}, 503);
    if (url.includes('api.datamuse.com')) return jsonResponse([{ word: 'resilient', defs: ['adj\tAble to recover quickly from difficulties.'] }]);
    throw new Error(`Unexpected URL ${url}`);
  } });
  assert.deepEqual([fb.word, fb.definition, fb.source], ['resilient', 'Able to recover quickly from difficulties.', 'datamuse']);
  assert.deepEqual(calls.map(u => new URL(u).hostname), ['freedictionaryapi.com', 'api.datamuse.com']);

  const startedAt = Date.now();
  await assert.rejects(() => fetchWordDetails('resilient', {
    storage: null, timeoutMs: 20,
    fetchImpl: (_u, opts) => new Promise((_r, rej) => opts.signal.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true }))
  }), e => isDictErr('NETWORK')(e) && !/timed out/i.test(e.message));
  assert.ok(Date.now() - startedAt < 250);
});

test('dictionary cache avoids repeat requests and serves offline fallback', async () => {
  const storage = new MemoryStorage();
  let calls = 0;
  const fetchImpl = async () => (++calls, jsonResponse([{ word: 'luminous', meanings: [{ partOfSpeech: 'adjective', definitions: [{ definition: 'Emitting light.' }] }] }]));
  await fetchWordDetails('luminous', { storage, fetchImpl });
  const fresh = await fetchWordDetails('luminous', { storage, fetchImpl });
  assert.deepEqual([calls, fresh.source], [1, 'cache']);
  const offline = await fetchWordDetails('luminous', { storage, force: true, fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.deepEqual([offline.definition, offline.source], ['Emitting light.', 'cache']);
});

test('dictionary sense filtering, merging, archival quote rejection, and contradictory example repair', async () => {
  const aug = await fetchWordDetails('augment', { storage: new MemoryStorage(), fetchImpl: async () => jsonResponse([{ word: 'augment', meanings: [{ partOfSpeech: 'verb', definitions: [{
    definition: 'To slow the tempo or meter, e.g. for a dramatic or stately passage.',
    example: 'Augmented reality enables virtual objects to be superimposed on the real world.'
  }] }] }]) });
  assert.match(aug.example, /composer.*theme.*slower/i);

  const storage = new MemoryStorage();
  const hist = await fetchWordDetails('outlandish', { storage, fetchImpl: async () => wikt('outlandish', 'adjective', [
    { definition: 'Appearing to be foreign; strange, unfamiliar.', quotes: [{ text: HISTORICAL }] }
  ]) });
  assert.deepEqual([hist.definition, hist.example, hist.needsExample], ['Appearing to be foreign; strange, unfamiliar.', '', true]);
  storage.setItem('keepvocab_dictionary_cache_v5', JSON.stringify({ outlandish: { cachedAt: Date.now(), data: { word: 'outlandish', senses: [{ definition: hist.definition, example: HISTORICAL }] } } }));
  const cachedHist = await fetchWordDetails('outlandish', { storage, fetchImpl: async () => assert.fail('Use cache') });
  assert.deepEqual([cachedHist.example, cachedHist.needsExample], ['', true]);

  const mod = await fetchWordDetails('outlandish', { storage: null, fetchImpl: async () => wikt('outlandish', 'adjective', [{
    definition: 'Appearing to be foreign; strange, unfamiliar.',
    quotes: [{ text: 'Theſe outlandiſh Garments are moſt ſtrange.' }, { text: 'The unfamiliar clothes looked outlandish to the visitors.' }]
  }], { source: { url: 'https://en.wiktionary.org/wiki/outlandish', license: { name: 'CC BY-SA 4.0' } } }) });
  assert.deepEqual([mod.example, mod.needsExample, mod.senses[0].sourceUrl, mod.senses[0].attribution],
    ['The unfamiliar clothes looked outlandish to the visitors.', false, 'https://en.wiktionary.org/wiki/outlandish', 'CC BY-SA 4.0']);

  const bank = await fetchWordDetails('bank', { storage: null, fetchImpl: async () => wikt('bank', 'noun', [
    { definition: 'A shelf for storing something.', tags: ['obsolete'] },
    { definition: 'A raised mass of material in a laboratory.', tags: ['technical', 'chemistry'] },
    { definition: 'Alternative spelling of banc.', tags: ['archaic'] },
    { definition: 'A place that keeps and lends money.', examples: ['The bank lent her money.'] },
    { definition: 'Land beside a river.', examples: ['They sat on the river bank.'] }
  ]) });
  assert.deepEqual([bank.senses.length, bank.senses[0].definition, bank.senses[1].definition, bank.senses[2].labels],
    [3, 'A place that keeps and lends money.', 'Land beside a river.', ['technical', 'chemistry']]);

  const arch = await fetchWordDetails('thee', { storage: null, fetchImpl: async () => wikt('thee', 'pronoun', [{ definition: 'The person being spoken to.', tags: ['archaic'] }]) });
  assert.deepEqual([arch.senses.length, arch.senses[0].labels], [1, ['archaic']]);

  const merged = await fetchWordDetails('outlandish', { storage: null, fetchImpl: async () => wikt('outlandish', 'adjective', [
    { definition: 'Appearing to be foreign; strange, unfamiliar.' },
    { definition: 'Appearing to be foreign, strange, unfamiliar.', examples: ['Their unfamiliar dress looked outlandish to the villagers.'] },
    { definition: 'Very unusual or strange.', examples: ['She proposed an outlandish plan.'] }
  ]) });
  assert.deepEqual([merged.senses.length, merged.senses[0].sourceDefinitions, merged.senses[0].example, merged.senses[1].definition],
    [2, ['Appearing to be foreign; strange, unfamiliar.', 'Appearing to be foreign, strange, unfamiliar.'], 'Their unfamiliar dress looked outlandish to the villagers.', 'Very unusual or strange.']);
});

test('Ukrainian translation caches offline, rejects echoes/quotas, segments long text, and deduplicates concurrent senses', async () => {
  const storage = new MemoryStorage();
  let calls = 0;
  const tx = await translateEnglishText('Move on foot.', { storage, fetchImpl: async url => {
    calls += 1;
    const req = new URL(url);
    assert.deepEqual([req.hostname, req.searchParams.get('langpair'), req.searchParams.get('q')], ['api.mymemory.translated.net', 'en|uk', 'Move on foot.']);
    return mm('Пересуватися пішки.');
  } });
  assert.equal(tx, 'Пересуватися пішки.');
  assert.equal(await translateEnglishText(' Move  on foot. ', { storage, fetchImpl: async () => assert.fail('Cache should avoid a request') }), tx);
  assert.equal(await translateEnglishText('Move on foot.', { storage, force: true, fetchImpl: async () => { throw new TypeError('offline'); } }), tx);
  assert.equal(calls, 1);

  for (const [text, status] of [['Move on foot.', 200], ['Ліміт перекладів вичерпано.', 403]]) {
    const s = new MemoryStorage();
    await assert.rejects(translateEnglishText('Move on foot.', { storage: s, fetchImpl: async () => mm(text, status) }));
    assert.equal(s.getItem('keepvocab_ukrainian_translation_cache_v1'), null);
  }

  const entry = { word: 'bank', phonetic: '/bæŋk/', senses: [
    { id: 'money', definition: 'A financial institution.', example: 'I went to the bank.', translation: 'A financial institution.', acceptedForms: ['bank', 'banks'] },
    { id: 'river', definition: 'Land beside a river.', example: 'They sat on the bank.', translation: 'Берег річки.' }
  ] };
  const tRes = await withUkrainianTranslations(entry, { translate: async def => (assert.equal(def, 'A financial institution.'), 'Фінансова установа.') });
  assert.deepEqual([tRes.word, tRes.phonetic, tRes.translationLanguage, tRes.senses[0].acceptedForms, entry.senses[0].translation,
    tRes.senses.map(s => s.definition), tRes.senses.map(s => s.example), tRes.senses.map(s => s.translation)],
    ['bank', '/bæŋk/', 'uk', ['bank', 'banks'], entry.senses[0].definition, entry.senses.map(s => s.definition), entry.senses.map(s => s.example), ['Фінансова установа.', 'Берег річки.']]);

  let failCalls = 0;
  const failed = await withUkrainianTranslations({ word: 'bank', senses: Array.from({ length: 20 }, (_, i) => ({ definition: `English sense ${i}.` })) },
    { translate: async () => { failCalls += 1; throw new TypeError('offline'); } });
  assert.ok(failCalls <= 3 && failed.senses.length === 20 && failed.senses.every(s => s.translation === '' && s.translationLanguage === 'en'));

  const source = Array.from({ length: 70 }, () => 'A detailed definition.').join(' '), segments = [];
  const segRes = await translateEnglishText(source, { storage: null, fetchImpl: async url => {
    const seg = new URL(url).searchParams.get('q');
    assert.ok(new TextEncoder().encode(seg).length <= 500);
    segments.push(seg);
    return mm('Докладне визначення.');
  } });
  assert.ok(segments.length > 1);
  assert.deepEqual([segments.join(' '), segRes], [source, segments.map(() => 'Докладне визначення.').join(' ')]);

  const sharedStorage = new MemoryStorage(), sources = ['A financial institution.', 'Land beside a river.'];
  let sharedCalls = 0;
  const deduped = await withUkrainianTranslations({ word: 'bank', senses: [{ definition: sources[0] }, { definition: sources[1] }, { definition: sources[0] }] }, {
    storage: sharedStorage,
    fetchImpl: async url => (++sharedCalls, mm(['Фінансова установа.', 'Берег річки.'][sources.indexOf(new URL(url).searchParams.get('q'))]))
  });
  assert.deepEqual([sharedCalls, deduped.senses.map(s => s.translation)], [2, ['Фінансова установа.', 'Берег річки.', 'Фінансова установа.']]);
  for (const s of sources) await translateEnglishText(s, { storage: sharedStorage, fetchImpl: async () => assert.fail('Both cache writes must survive') });
});

test('library translation backfill respects language mode, preserves metadata, guards in-flight changes, and bounds concurrency', async () => {
  const en = txFixture(2, 'en');
  assert.equal(await backfillLibraryTranslations(en.words, { persistence: en.persistence, translate: async () => assert.fail('English mode must not translate') }), 0);

  const uk = txFixture(), original = uk.words[0];
  assert.equal(await backfillLibraryTranslations(uk.words, { persistence: uk.persistence, translationLanguage: 'uk', translate: async () => 'Українське значення.' }), 1);
  const updated = uk.persistence.getAllWords()[0];
  assert.deepEqual([updated.translation, updated.translationLanguage], ['Українське значення.', 'uk']);
  for (const f of ['id', 'senseId', 'definition', 'example', 'acceptedForms', 'reviewCount', 'difficulty', 'mastered']) assert.deepEqual(updated[f], original[f]);
  assert.equal(await backfillLibraryTranslations([updated], { persistence: uk.persistence, translate: async () => assert.fail('Existing Ukrainian hints should be retained') }), 0);

  for (const change of ['manual', 'definition', 'delete']) {
    const { persistence, words } = txFixture();
    let resolveTx;
    const pending = backfillLibraryTranslations(words, { persistence, translate: () => new Promise(r => { resolveTx = r; }) });
    await Promise.resolve();
    if (change === 'manual') persistence.updateWord(words[0].id, { translation: 'Мій власний переклад.', translationLanguage: 'uk' });
    else if (change === 'definition') persistence.updateWord(words[0].id, { definition: 'A newly chosen meaning.' });
    else persistence.deleteWord(words[0].id);
    resolveTx('Автоматичний переклад.');
    assert.equal(await pending, 0);
    if (change === 'manual') assert.equal(persistence.getAllWords()[0].translation, 'Мій власний переклад.');
    if (change === 'definition') assert.equal(persistence.getAllWords()[0].definition, 'A newly chosen meaning.');
    if (change === 'delete') assert.equal(persistence.getAllWords().length, 0);
  }

  for (const change of ['english', 'cancel', 'stale']) {
    const { persistence, words } = txFixture();
    const controller = new AbortController();
    let current = true, resolveTx;
    const pending = backfillLibraryTranslations(words, { persistence, signal: controller.signal, isCurrent: () => current, translate: () => new Promise(r => { resolveTx = r; }) });
    await Promise.resolve();
    if (change === 'english') persistence.updateSettings({ translationLanguage: 'en' });
    if (change === 'cancel') controller.abort();
    if (change === 'stale') current = false;
    resolveTx('Українське значення.');
    assert.deepEqual([await pending, persistence.getAllWords()[0].translationLanguage], [0, 'en']);
  }

  const batch = txFixture(30);
  let active = 0, peak = 0, calls = 0;
  const opts = { persistence: batch.persistence, maxWords: 5, concurrency: 2, translate: async () => {
    calls += 1; active += 1; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 1));
    active -= 1; return 'Українське значення.';
  } };
  assert.deepEqual(await Promise.all([backfillLibraryTranslations(batch.words, opts), backfillLibraryTranslations(batch.words, opts)]), [5, 5]);
  assert.deepEqual([calls, peak], [5, 2]);
  let failedCalls = 0;
  assert.equal(await backfillLibraryTranslations(batch.persistence.getAllWords(), { persistence: batch.persistence, concurrency: 2, translate: async () => { failedCalls += 1; throw new TypeError('offline'); } }), 0);
  assert.ok(failedCalls <= 2);
});
