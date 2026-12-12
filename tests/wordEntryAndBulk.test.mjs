import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareBulkLearnerExplanations, prepareWordsForLibrary, wordEntryToWord } from '../js/services/wordEntry.js';
import { attachImagesSequentially, BULK_LOOKUP_DELAY_MS, bulkResultToWord, dedupeBulkResults, lookupBulkWords, MAX_BULK_WORDS, parseBulkWordList, retryMissingBulkWords } from '../js/services/bulkWords.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { saveGeminiSettings } from '../js/services/geminiSettings.js';
import { geminiResponse } from './helpers/testEnv.mjs';

const storageWithKey = apiKey => { const s = new MemoryStorage(); saveGeminiSettings({ apiKey }, s, { silent: true }); return s; };

test('shared save pipeline attaches images, generates/reuses per-meaning scenes, handles translations, and keeps saves non-blocking', async () => {
  const entry = { word: 'coffee', lemma: 'coffee', audioUrl: 'https://example.test/audio.mp3', senses: [{ definition: 'A drink made from roasted coffee beans.', translation: 'Напій із обсмажених кавових зерен.', partOfSpeech: 'noun', acceptedForms: ['coffee', 'coffees'], example: 'I would like a coffee.' }] };
  const word = wordEntryToWord(entry);
  const [attached] = await prepareWordsForLibrary([word], {
    existingWords: [{ id: 'old-word', imageUrl: 'https://example.test/old.jpg' }],
    findImages: async (item, opts) => {
      assert.deepEqual([item.definition, opts.excludeUrls, opts.limit, opts.aiScenes], [entry.senses[0].definition, ['https://example.test/old.jpg'], 9, false]);
      return [{ url: 'https://example.test/coffee.jpg', attribution: 'Photo author', license: 'CC0' }];
    }
  });
  assert.deepEqual([attached.imageUrl, attached.imageAttribution, attached.audioUrl, attached.acceptedForms, attached.translation, attached.translationLanguage, word.imageUrl],
    ['https://example.test/coffee.jpg', 'Photo author', entry.audioUrl, ['coffee', 'coffees'], entry.senses[0].translation, 'uk', undefined]);

  const storage = storageWithKey('fake-key-for-per-meaning-image-scenes');
  const words = [
    { word: 'notice', partOfSpeech: 'noun', definition: 'A warning about a change.', sourceDefinition: 'A formal warning of an upcoming change.' },
    { word: 'notice', partOfSpeech: 'noun', definition: 'Attention given to somebody.', sourceDefinition: 'Careful attention paid to somebody or something.' }
  ];
  const before = structuredClone(words), otherMeaning = 'A short written announcement displayed publicly.';
  const scenes = ['tenant reading eviction letter beside apartment doorway', 'teacher listening closely beside child holding toy'];
  const alts = ['landlord handing a folded warning letter to tenant', 'listener leaning forward while another person speaks'];
  let requests = 0;
  const sceneOpts = {
    storage, translationLanguage: 'en', imageCandidateBudget: 6, existingWords: [{ word: 'notice', definition: otherMeaning }],
    fetchImpl: async (_u, req) => {
      requests += 1;
      const items = JSON.parse(JSON.parse(req.body).contents[0].parts[0].text.match(/\nSenses: ([^\n]+)/)[1]);
      assert.equal(items.length, 2);
      for (const [i, item] of items.entries()) {
        assert.equal(item.definition || item.sourceDefinition, words[i].sourceDefinition);
        assert.ok(item.otherDefinitions.includes(otherMeaning));
      }
      return geminiResponse({ items: items.map((item, i) => ({ id: item.id, scenes: [scenes[i], alts[i]] })).reverse() });
    },
    findImages: async (item, searchOpts) => {
      const i = words.findIndex(w => w.sourceDefinition === item.sourceDefinition);
      assert.deepEqual([item.imageScenes.scenes, searchOpts.aiScenes], [[scenes[i], alts[i]], false]);
      return [{ url: `https://example.test/notice-${i}.jpg`, searchQuery: scenes[i] }];
    }
  };
  const saved = await prepareWordsForLibrary(words, sceneOpts);
  assert.deepEqual([requests, saved.map(w => w.imageScenes.scenes), new Set(saved.map(w => w.imageUrl)).size], [1, scenes.map((s, i) => [s, alts[i]]), 2]);
  await prepareWordsForLibrary(saved, sceneOpts);
  assert.equal(requests, 1);
  assert.deepEqual(words, before);

  const [offline] = await prepareWordsForLibrary([{ word: 'coffee', definition: 'A hot drink.', translation: 'A hot drink.' }], {
    translationLanguage: 'uk', translate: async () => { throw new Error('offline'); }, findImages: async () => { throw new Error('offline'); }
  });
  assert.deepEqual([offline.definition, offline.courseId, offline.translation, offline.translationLanguage], ['A hot drink.', 'english', '', 'en']);
  await assert.rejects(prepareWordsForLibrary([{ word: 'coffee' }], { findImages: async () => assert.fail('Should not search') }), /Choose a meaning/);

  const [manualUk] = await prepareWordsForLibrary([{ word: 'walk', definition: 'Move on foot.', example: 'We walk every day.' }], {
    translationLanguage: 'uk', translate: async def => (assert.equal(def, 'Move on foot.'), 'Пересуватися пішки.'), findImages: async () => []
  });
  assert.deepEqual([manualUk.definition, manualUk.example, manualUk.translation, manualUk.translationLanguage], ['Move on foot.', 'We walk every day.', 'Пересуватися пішки.', 'uk']);

  const enMode = await prepareWordsForLibrary([{ word: 'walk', definition: 'Move on foot.' }, { word: 'bank', definition: 'Land beside a river.', translation: 'Берег річки.', translationLanguage: 'uk' }],
    { translationLanguage: 'en', translate: async () => assert.fail('English mode must not request a translation'), findImages: async () => [] });
  assert.deepEqual(enMode.map(w => [w.translation, w.translationLanguage]), [['Move on foot.', 'en'], ['Берег річки.', 'uk']]);
  assert.deepEqual(await prepareWordsForLibrary([], { translate: async () => assert.fail('Should not translate'), findImages: async () => assert.fail('Should not search') }), []);

  const optStorage = storageWithKey('fake-key-for-optional-examples-tests');
  for (const example of ['', 'I think I have ſeen your Ladyſhip in ſuch an outlandiſh one.']) {
    const [item] = await prepareWordsForLibrary([{ word: 'outlandish', definition: 'Strange or unfamiliar.', example }], {
      requireExamples: true, storage: optStorage, aiScenes: false, fetchImpl: async () => assert.fail('Saving must not request an explanation'), findImages: async () => []
    });
    assert.deepEqual([item.word, item.example, item.needsExample], ['outlandish', '', true]);
  }
  const batch = await prepareWordsForLibrary([{ word: 'outlandish', definition: 'Strange or unfamiliar.', example: 'some shit' }, { word: 'walk', definition: 'Move on foot.', example: '' }],
    { storage: optStorage, aiScenes: false, fetchImpl: async () => assert.fail('No explanation request'), findImages: async () => [] });
  assert.ok(batch.length === 2 && batch.every(w => w.example === ''));
});

test('bulk clarity preparation batches selected senses only and Skip aborts image search cleanly', async () => {
  const rows = [
    { term: 'meticulous', status: 'ready', data: { word: 'meticulous', senses: [{ id: 'sense-1', definition: 'The quality or condition of being scrupulously attentive to minute particulars.', example: '' }] } },
    { term: 'missing', status: 'manual', error: 'Not found', manualDefinition: 'My meaning' },
    { term: 'careful', status: 'ready', data: { word: 'careful', senses: [{ id: 'sense-1', definition: 'Characterized by attention and caution.', example: '' }] } }
  ];
  const before = structuredClone(rows);
  let requests = 0;
  const clarified = await prepareBulkLearnerExplanations(rows, {
    storage: storageWithKey('fake-key-for-bulk-clarity-tests'), learnerExplanations: true,
    fetchImpl: async (_u, opts) => {
      requests += 1;
      const body = JSON.parse(opts.body), prompt = body.contents[0].parts[0].text;
      assert.ok(body.generationConfig.maxOutputTokens < 3072);
      const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\nSenses: ') + 9));
      assert.deepEqual(items.map(i => i.word), ['meticulous', 'careful']);
      return geminiResponse({ senses: items.map(i => ({ id: i.id, meaningPreserved: true, definition: 'Paying close attention to avoid mistakes.', example: `She was ${i.word} when checking the figures.`, usageNote: '' })) });
    }
  });
  assert.deepEqual([requests, clarified[0].data.definition, clarified[2].data.definition, clarified[1], clarified[0].data.senses[0].id, clarified[2].data.senses[0].id],
    [1, 'Paying close attention to avoid mistakes.', 'Paying close attention to avoid mistakes.', rows[1], 'sense-1', 'sense-1']);
  assert.deepEqual(rows, before);

  const unused = { id: 'unused', definition: 'Characterized by minute attention to details.' }, selected = { id: 'selected', definition: 'Characterized by attention and caution.' };
  let requested = 0;
  const [one] = await prepareBulkLearnerExplanations([{ term: 'careful', status: 'ready', selectedSenseIndex: 1, data: { word: 'careful', senses: [unused, selected] } }], {
    storage: storageWithKey('fake-key-for-selected-meaning-tests'), learnerExplanations: true,
    fetchImpl: async (_u, opts) => {
      const prompt = JSON.parse(opts.body).contents[0].parts[0].text;
      const senses = JSON.parse(prompt.slice(prompt.lastIndexOf('\nSenses: ') + 9));
      requested += senses.length;
      assert.equal(senses[0].sourceDefinition, selected.definition);
      return geminiResponse({ senses: [{ id: '0', meaningPreserved: true, definition: 'Paying attention to avoid mistakes.', example: 'She was careful when checking the figures.', usageNote: '' }] });
    }
  });
  assert.deepEqual([requested, one.data.senses[0], one.data.senses[1].definition], [1, unused, 'Paying attention to avoid mistakes.']);

  const controller = new AbortController();
  let started, finishLate;
  const searching = new Promise(r => { started = r; });
  const pending = prepareWordsForLibrary([{ word: 'walk', definition: 'Move on foot.', example: '' }, { word: 'bank', definition: 'Land beside a river.', example: '' }], {
    translationLanguage: 'uk', translate: async () => 'Підготовлений переклад.', skipImagesSignal: controller.signal,
    findImages: (_w, opts) => (assert.equal(opts.limit, 9), started(), new Promise(r => { finishLate = r; }))
  });
  await searching;
  controller.abort();
  const skipped = await pending;
  assert.deepEqual(skipped.map(i => i.word), ['walk', 'bank']);
  assert.ok(skipped.every(i => i.translationLanguage === 'uk' && i.translation === 'Підготовлений переклад.' && !i.imageUrl && !i.imageCandidates));
  const snap = structuredClone(skipped);
  finishLate([{ url: 'https://example.test/late-proposal.jpg' }]);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(skipped, snap);
});

test('bulk list parsing, sequential 100-word lookup, retries, dedupe, and sense conversion', async () => {
  assert.deepEqual(parseBulkWordList('resilient\n• meticulous, take into account; Resilient\n2. pragmatic'), ['resilient', 'meticulous', 'take into account', 'pragmatic']);
  assert.deepEqual([MAX_BULK_WORDS, BULK_LOOKUP_DELAY_MS, parseBulkWordList(Array.from({ length: 125 }, (_, i) => `word${i}`).join('\n')).length], [100, 150, 100]);

  const terms = Array.from({ length: 100 }, (_, i) => `word${i + 1}`), started = [], progress = [];
  let active = 0, maxActive = 0;
  const results = await lookupBulkWords(terms, async term => {
    started.push(term); active += 1; maxActive = Math.max(maxActive, active);
    await new Promise(r => setTimeout(r, 1)); active -= 1;
    return { word: term, senses: [{ partOfSpeech: 'noun', definition: `${term} definition` }] };
  }, { delayMs: 0, onProgress: e => progress.push(e.completed) });
  assert.deepEqual([results.length, maxActive, progress.at(-1)], [100, 1, 100]);
  assert.deepEqual(started, terms);
  assert.deepEqual(results.map(r => r.term), terms);

  const partial = await lookupBulkWords(['first', 'second', 'third'], async term => term === 'second' ? Promise.reject(new Error('Not found')) : ({ word: term, senses: [{ partOfSpeech: 'noun', definition: `${term} definition` }] }));
  assert.deepEqual(partial.map(r => [r.term, r.status]), [['first', 'ready'], ['second', 'manual'], ['third', 'ready']]);
  assert.deepEqual([bulkResultToWord(partial[0]).definition, bulkResultToWord(partial[1], 0, 'A manual meaning.').definition], ['first definition', 'A manual meaning.']);
  let retryCalls = 0;
  const [recovered] = await lookupBulkWords(['recover'], async term => ++retryCalls === 1 ? Promise.reject(Object.assign(new Error('Temporarily unavailable'), { code: 'NETWORK' })) : ({ word: term, senses: [{ definition: 'Recovered.' }] }), { retries: 1, retryDelayMs: 0 });
  assert.deepEqual([retryCalls, recovered.status], [2, 'ready']);
  const origRows = [
    { term: 'ready', status: 'ready', data: { word: 'ready', definition: 'Already present.' } },
    { term: 'recover', status: 'manual', error: 'Temporary failure' },
    { term: 'still-missing', status: 'manual', error: 'Not found', manualDefinition: 'My draft.', manualTranslation: 'Моя чернетка.' }
  ];
  const retrySeen = [];
  const retried = await retryMissingBulkWords(origRows, async term => (retrySeen.push(term), term === 'still-missing' ? Promise.reject(new Error('Not found again')) : ({ word: term, senses: [{ definition: 'Recovered meaning.' }] })), { delayMs: 0 });
  assert.deepEqual([retrySeen, retried[0], retried[1].status, retried[2].status, retried[2].manualDefinition, retried[2].manualTranslation],
    [['recover', 'still-missing'], origRows[0], 'ready', 'manual', 'My draft.', 'Моя чернетка.']);
  assert.deepEqual(dedupeBulkResults([{ term: 'recieve', status: 'ready', data: { word: 'receive', correctedFrom: 'recieve' } }, { term: 'receive', status: 'ready', data: { word: 'receive' } }, { term: 'accept', status: 'ready', data: { word: 'accept' } }]).map(r => r.data.word), ['receive', 'accept']);
  const converted = bulkResultToWord({ term: 'bank', status: 'ready', data: { word: 'bank', phonetic: '/bæŋk/', audioUrl: 'https://audio.example/bank.mp3', senses: [{ partOfSpeech: 'noun', definition: 'A financial institution.' }, { partOfSpeech: 'noun', definition: 'Land beside a river.', translation: 'Берег річки.', example: 'They sat on the bank.' }] } }, 1);
  const manUk = bulkResultToWord({ term: 'bank', status: 'manual', manualTranslation: 'Берег річки.' }, 0, 'Land beside a river.');
  const manEn = bulkResultToWord({ term: 'bank', status: 'manual' }, 0, 'Land beside a river.');
  assert.deepEqual([converted.definition, converted.audioUrl, converted.example, converted.translation, converted.translationLanguage, manUk.definition, manUk.translation, manUk.translationLanguage, manEn.translation, manEn.translationLanguage],
    ['Land beside a river.', 'https://audio.example/bank.mp3', 'They sat on the bank.', 'Берег річки.', 'uk', 'Land beside a river.', 'Берег річки.', 'uk', 'Land beside a river.', 'en']);
});

test('sequential bulk image attachment enforces uniqueness, supports abort/skip, and holds below-threshold candidates', async () => {
  const words = Array.from({ length: 12 }, (_, i) => ({ word: `term${i}`, definition: `Meaning ${i}` })), exclusions = [];
  let active = 0, maxActive = 0;
  const enriched = await attachImagesSequentially(words, async (w, opts) => {
    assert.deepEqual([opts.limit, opts.aiScenes], [9, false]);
    active += 1; maxActive = Math.max(maxActive, active); exclusions.push([...opts.excludeUrls]);
    await new Promise(r => setTimeout(r, 1)); active -= 1;
    return [{ url: `https://images.example/${w.word}.jpg`, sourceUrl: `https://source.example/${w.word}`, attribution: `Photographer for ${w.word}`, license: 'Example License', searchQuery: `${w.word} meaning` }];
  });
  assert.deepEqual([maxActive, enriched.length, enriched[0].imageAttribution, enriched[0].imageCandidates[0].url, enriched[11].imageSearchQuery],
    [1, words.length, 'Photographer for term0', enriched[0].imageUrl, 'term11 meaning']);
  assert.ok(exclusions[1].includes('https://images.example/term0.jpg'));

  const shared = { url: 'https://images.example/shared.jpg', sourceUrl: 'https://sources.example/shared' };
  const unique = { url: 'https://images.example/second.jpg', sourceUrl: 'https://sources.example/second' };
  const distinct = await attachImagesSequentially([{ word: 'bank', definition: 'A financial institution.' }, { word: 'bank', definition: 'Land beside a river.' }],
    async w => w.definition.includes('financial') ? [shared] : [shared, { ...shared, url: 'https://images.example/shared-resized.jpg' }, unique]);
  assert.deepEqual([distinct[0].imageUrl, distinct[1].imageUrl, distinct[1].imageCandidates], [shared.url, unique.url, [unique]]);

  for (const lateFailure of [false, true]) {
    const batch = ['first', 'second', 'third'].map(w => ({ word: w, definition: `The meaning of ${w}.` })), before = structuredClone(batch);
    const ctrl = new AbortController(), progress = [], searched = [];
    let finishLate, failLate, activeSignal, reachedSecond;
    const secondStarted = new Promise(r => { reachedSecond = r; });
    const prepared = attachImagesSequentially(batch, async (w, opts) => {
      searched.push(w.word); activeSignal = opts.signal;
      if (w.word === 'first') return [{ url: 'https://example.test/first.jpg' }];
      reachedSecond(); return new Promise((res, rej) => { finishLate = res; failLate = rej; });
    }, { skipImagesSignal: ctrl.signal, onProgress: item => progress.push(item) });
    await secondStarted;
    ctrl.abort();
    const saved = await prepared;
    assert.deepEqual([saved, activeSignal.aborted, searched, progress.length], [before, true, ['first', 'second'], 1]);
    if (lateFailure) failLate(new Error('Late network failure')); else finishLate([{ url: 'https://example.test/too-late.jpg' }]);
    await new Promise(r => setImmediate(r));
    assert.deepEqual([saved, batch, progress.length, searched], [before, before, 1, ['first', 'second']]);
  }

  const preAborted = new AbortController(); preAborted.abort();
  const kept = await attachImagesSequentially([{ word: 'kept', definition: 'A saved meaning.', imageUrl: 'https://example.test/original.jpg', imageCandidates: [{ url: 'https://example.test/proposal.jpg' }] }],
    async () => assert.fail('Skipped images must not start any provider'), { skipImagesSignal: preAborted.signal });
  assert.deepEqual([kept[0].imageUrl, kept[0].imageCandidates], ['https://example.test/original.jpg', undefined]);

  const photo = { url: 'https://review.test/low-cosine.jpg', ml: { belowThreshold: true, cosine: 0.18 } };
  const [below] = await attachImagesSequentially([{ word: 'probe', definition: 'An exact meaning.' }], async () => [photo]);
  assert.deepEqual([below.imageUrl, below.imageCandidates], [undefined, [photo]]);
});
