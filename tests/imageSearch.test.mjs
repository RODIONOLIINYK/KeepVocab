import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVisualSceneDescriptions, buildVisualSearchQueries, canonicalVisualTerm, compactGeneratedScene,
  compactVisualSearchQuery, filterLoadableImages, findLibraryOfCongressImages, findNasaImages,
  findPexelsImages, findRelevantImages, findWikimediaImages, generateVisualScenesWithGemini,
  getImageProviderBackupRecord, getImageProviderSettings, imageFeedbackFor, imageSceneRecordFor,
  imageSenseFingerprint, isConcreteVisualScene, isPhysicalObjectSense, prepareImageScenes,
  rankImageCandidates, rankOpenverseImages, restoreImageProviderBackupRecord, saveImageProviderSettings,
  updateImageFeedback,
} from '../js/services/imageSearch.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { imageClipPrompts } from '../js/services/imageLearning.js';
import { createImageScoringSession } from '../js/services/imagePixels.js';
import { withGlobals, makeStorage, jsonResponse, geminiResponse } from './helpers/testEnv.mjs';

const keyStorage = (budget = '6') => makeStorage({ keepvocab_gemini_live_key_v1: 'test-image-api-key', keepvocab_image_candidate_budget: budget });
const sceneA = 'person balancing stones beside quiet water';
const sceneB = 'hands stacking smooth rocks beside a stream';
const scenePair = [sceneA, sceneB];
const requestedSenses = opts => JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text.split('Senses: ')[1].split('\n')[0]);
const sense = id => ({ word: `imageprobe${id}`, partOfSpeech: 'adjective', definition: `A particular difficult meaning number ${id} which needs an exact visible illustration.` });
const pexelsRes = photos => jsonResponse({ photos });
const openverseRes = results => jsonResponse({ results });

test('candidate load validation limits concurrency, retries failures, preserves order, and no-ops without loader', async () => {
  const cands = ['first', 'retry', 'broken', 'last'].map(name => ({ url: `https://images.example/${name}.jpg`, title: name }));
  let active = 0, maxActive = 0;
  const attempts = new Map();
  const loaded = await filterLoadableImages(cands, {
    limit: 3, concurrency: 2, retryDelayMs: 1,
    loadImage: async url => {
      active++; maxActive = Math.max(maxActive, active);
      const count = (attempts.get(url) || 0) + 1; attempts.set(url, count);
      await new Promise(r => setTimeout(r, 2)); active--;
      return url.includes('/broken.') ? false : url.includes('/retry.') ? count > 1 : true;
    },
  });
  assert.deepEqual([maxActive, attempts.get(cands[1].url), attempts.get(cands[2].url), loaded.map(i => i.title)], [2, 2, 2, ['first', 'retry', 'last']]);
  const one = [{ url: 'https://images.example/one.jpg' }];
  assert.deepEqual(await filterLoadableImages(one), one);
});

test('query derivation, scene descriptions, Openverse ranking, and visual-scene validation are sense-specific and concrete', () => {
  assert.equal(canonicalVisualTerm('to run'), 'run');
  const runQ = buildVisualSearchQueries({ word: 'to run', partOfSpeech: 'verb', definition: 'move at a speed faster than a walk' });
  assert.ok(runQ.some(q => q.includes('athlete sprinting')) && runQ.some(q => q.includes('run move speed faster')) && !runQ.some(q => /phrasal|grammar|worksheet/.test(q)));

  assert.deepEqual(rankOpenverseImages([
    { title: 'Phrasal verb trees worksheet.png', tags: ['people', 'running'] },
    { title: 'A rainy evening.jpg', tags: ['running water'] },
    { title: 'People running in the park.jpg', tags: ['people', 'running'], category: 'photograph' },
  ], 'people running').map(i => i.title), ['People running in the park.jpg']);
  assert.deepEqual(rankOpenverseImages([
    { title: 'Silly face group photo', tags: ['silly', 'face'] },
    { title: 'Silly face group photo - op5', tags: ['silly', 'face'] },
    { title: 'Giraffe making a silly face', tags: ['silly', 'face'] },
  ], 'silly face').map(i => i.title), ['Silly face group photo', 'Giraffe making a silly face']);

  const idiotQ = buildVisualSearchQueries({ word: 'idiot', partOfSpeech: 'noun', definition: 'A stupid or foolish person.' });
  assert.ok(idiotQ.some(q => /person/.test(q)) && /confused person|obvious mistake/.test(idiotQ[0]) && idiotQ[0] !== 'idiot');

  const ephA = buildVisualSearchQueries({ word: 'ephemeral', partOfSpeech: 'adjective', definition: 'lasting for a very short time', example: 'The beauty of cherry blossoms is ephemeral.' });
  const ephB = buildVisualSearchQueries({ word: 'ephemeral', partOfSpeech: 'adjective', definition: 'lasting for a very short time', example: 'A completely different online dictionary context about city traffic.' });
  assert.deepEqual(ephA, ephB);
  assert.equal(ephA.some(q => /cherry|blossom|traffic|city/.test(q)), false);

  const louder = buildVisualSearchQueries({ word: 'augment', partOfSpeech: 'verb', definition: 'To increase; to make larger or supplement.' });
  const musical = buildVisualSearchQueries({ word: 'augment', partOfSpeech: 'verb', definition: 'To slow the tempo or meter for a dramatic passage.' });
  const bio = buildVisualSearchQueries({ word: 'proliferation', partOfSpeech: 'noun', definition: 'The process by which an organism produces others of its kind; breeding and reproduction.' });
  assert.match(louder[0], /inflating|grows/); assert.match(musical[0], /conductor|orchestra/); assert.match(bio[0], /organism|produces|breeding/);
  assert.notEqual(louder[0], musical[0]);

  assert.equal(compactGeneratedScene('A family relaxing on the grassy river edge at sunset'), 'a family relaxing on the grassy river edge at sunset');
  const detach = buildVisualSceneDescriptions({ word: 'detachment', partOfSpeech: 'noun', definition: 'The action or process of detaching or separating something.' });
  assert.deepEqual(detach, ['carabiner unclipped from a climbing rope', 'mechanic removing a wheel from a bicycle', 'person unplugging a cable from a wall socket']);
  assert.equal(detach.some(s => /cut|sheet/.test(s)), false);

  const conquest = { word: 'conquest', definition: 'A victory gained through force.' };
  assert.deepEqual([
    isConcreteVisualScene('conquest victory gained through force', conquest),
    isConcreteVisualScene('victory gained through military force', conquest),
    isConcreteVisualScene('soldier planting a flag on a captured hilltop', conquest),
    isConcreteVisualScene('soldier planting flag on captured hilltop', conquest),
    compactVisualSearchQuery('soldier planting a flag on a captured hilltop'),
  ], [false, false, true, true, 'soldier planting flag captured hilltop']);
  assert.deepEqual(buildVisualSceneDescriptions(conquest), ['soldier planting flag on captured hilltop', 'victorious army entering a captured fortress', 'leader overlooking territory after a battle']);

  const move = { word: 'run', partOfSpeech: 'verb', definition: 'Move quickly on foot.' };
  const biz = { word: 'run', partOfSpeech: 'verb', definition: 'Manage and operate a business.' };
  assert.match(buildVisualSearchQueries(move)[0], /athlete sprinting/);
  assert.match(buildVisualSearchQueries(biz)[0], /manager directing employees/);
  assert.notEqual(buildVisualSearchQueries(move)[0], buildVisualSearchQueries(biz)[0]);
  assert.notDeepEqual(buildVisualSceneDescriptions(move), buildVisualSceneDescriptions(biz));
  assert.match(buildVisualSceneDescriptions(move)[0], /athlete sprinting/);
  assert.match(buildVisualSceneDescriptions(biz)[0], /manager directing employees/);

  const customQ = buildVisualSearchQueries({ word: 'augment', partOfSpeech: 'verb', definition: 'To slow the tempo or meter for a dramatic passage.', imageCustomConcept: 'conductor slowing an orchestra' });
  assert.equal(customQ[0], 'conductor slowing an orchestra'); assert.ok(customQ.some(q => /tempo|meter/.test(q)));

  const sameA = buildVisualSceneDescriptions({ word: 'malleable', partOfSpeech: 'adjective', definition: 'capable of being shaped by hand', example: 'Metal can be malleable.' });
  const sameB = buildVisualSceneDescriptions({ word: 'unrelated spelling', partOfSpeech: 'noun', definition: 'capable of being shaped by hand', example: 'A baker made bread.' });
  assert.deepEqual(sameA, sameB); assert.equal(sameA.some(q => /metal|baker|bread|malleable|unrelated/.test(q)), false);

  const longScene = 'a worker removing a wooden notice from the entrance to a closed shop';
  assert.deepEqual([compactGeneratedScene(longScene), isConcreteVisualScene(longScene, sense('longscene')), isConcreteVisualScene(`${longScene} while another worker carefully watches from the busy street`, sense('longscene'))], [longScene, true, false]);
  assert.notEqual(compactVisualSearchQuery('person plugging cable into wall socket'), compactVisualSearchQuery('person unplugging cable from wall socket'));
  assert.match(compactVisualSearchQuery('person refusing money without touching offered cash'), /without/);
  assert.match(compactVisualSearchQuery(longScene), /closed shop$/);
});

test('providers parse metadata, paginate, mix concurrently, respect settings/exclusions, and skip LOC in renderer', async t => {
  let reqUrl = '', auth = '';
  const pexels = await findPexelsImages('inflating balloon', 'device-key', async (u, o) => {
    reqUrl = u; auth = o.headers.Authorization;
    return pexelsRes([{ id: 42, width: 1200, height: 800, url: 'https://www.pexels.com/photo/42/', photographer: 'A Photographer', alt: 'A person inflating a red balloon', src: { large: 'https://images.pexels.com/photos/42/large.jpeg' } }]);
  });
  assert.deepEqual([new URL(reqUrl).searchParams.get('query'), auth, pexels[0].source, pexels[0].attribution, pexels[0].sourceUrl], ['inflating balloon', 'device-key', 'Pexels', 'A Photographer via Pexels', 'https://www.pexels.com/photo/42/']);
  const med = await findPexelsImages('medium-preview-optimization', 'key', async () => pexelsRes([{ url: 'https://pexels.test/source', alt: 'Medium preview', src: { medium: 'https://pexels.test/medium.jpg', large: 'https://pexels.test/large.jpg' } }]));
  assert.deepEqual([med[0].url, med[0].thumbnailUrl], ['https://pexels.test/medium.jpg', 'https://pexels.test/medium.jpg']);

  const wiki = await findWikimediaImages('people running', async u => {
    reqUrl = u;
    return jsonResponse({ query: { pages: { 42: { title: 'File:People running in a city park.jpg', imageinfo: [{ thumburl: 'https://upload.wikimedia.org/running-thumb.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:People_running.jpg', thumbwidth: 1200, thumbheight: 800, mime: 'image/jpeg', extmetadata: { Artist: { value: '<b>A Photographer</b>' }, LicenseShortName: { value: 'CC BY-SA 4.0' } } }] } } } });
  });
  assert.deepEqual([new URL(reqUrl).searchParams.get('origin'), new URL(reqUrl).searchParams.get('gsrnamespace'), wiki[0].source, wiki[0].attribution, wiki[0].license], ['*', '6', 'Wikimedia Commons', 'A Photographer via Wikimedia Commons', 'CC BY-SA 4.0']);
  const noPdf = await findWikimediaImages('unique-pdf-filter-query', async () => jsonResponse({ query: { pages: { 1: { title: 'File:Vocabulary handbook.pdf', imageinfo: [{ thumburl: 'https://upload.wikimedia.org/handbook.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Handbook.pdf', mime: 'application/pdf' }] }, 2: { title: 'File:Vocabulary learner.jpg', imageinfo: [{ thumburl: 'https://upload.wikimedia.org/learner.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Learner.jpg', mime: 'image/jpeg', extmetadata: {} }] } } } }));
  assert.deepEqual(noPdf.map(i => i.title), ['Vocabulary learner.jpg']);

  const loc = await findLibraryOfCongressImages('bank customer money', async u => {
    reqUrl = u;
    return jsonResponse({ results: [{ id: 'http://www.loc.gov/item/123/', title: 'Customer depositing money at a bank counter', image_url: ['https://tile.loc.gov/thumb.jpg', 'https://tile.loc.gov/medium.jpg'], contributor: ['Example photographer'], subject: ['banks', 'customers', 'money'], item: { rights_advisory: 'No known restrictions on publication.' } }] });
  });
  const locU = new URL(reqUrl);
  assert.deepEqual([locU.origin, locU.pathname, locU.searchParams.get('q'), locU.searchParams.get('fo'), loc[0].source, loc[0].sourceUrl], ['https://www.loc.gov', '/photos/', 'bank customer money', 'json', 'Library of Congress', 'https://www.loc.gov/item/123/']);
  assert.match(loc[0].attribution, /Example photographer/);

  const nasa = await findNasaImages('astronaut planting flag moon', async u => {
    reqUrl = u;
    return jsonResponse({ collection: { items: [{ data: [{ nasa_id: 'AS11-40-5875', title: 'Astronaut planting a flag on the Moon', center: 'JSC', keywords: ['astronaut', 'flag', 'moon'] }], links: [{ href: 'https://images-assets.nasa.gov/image/AS11-40-5875/preview.jpg', render: 'image' }] }] } });
  });
  const nasaU = new URL(reqUrl);
  assert.deepEqual([nasaU.origin, nasaU.searchParams.get('media_type'), nasa[0].source, nasa[0].sourceUrl], ['https://images-api.nasa.gov', 'image', 'NASA Images', 'https://images.nasa.gov/details/AS11-40-5875']);
  assert.match(nasa[0].attribution, /JSC via NASA/);

  const concept = 'soldier planting flag captured hilltop';
  let started = 0, releaseAll;
  const barrier = new Promise(r => { releaseAll = r; });
  const mixed = await findRelevantImages({ word: 'conquest', definition: 'A victory gained through force.' }, {
    aiScenes: false, extraQueries: [concept], onlyExtraQueries: true, limit: 10,
    fetchImpl: async u => {
      const url = new URL(u); if (++started === 4) releaseAll(); await barrier;
      const titles = [1, 2, 3].map(i => `${concept} ${url.hostname} ${i}`);
      if (url.hostname === 'api.openverse.org') return openverseRes(titles.map((title, i) => ({ title, thumbnail: `https://openverse.example/${i}.jpg`, foreign_landing_url: `https://openverse.example/source/${i}`, tags: concept.split(' '), category: 'photograph' })));
      if (url.hostname === 'commons.wikimedia.org') return jsonResponse({ query: { pages: Object.fromEntries(titles.map((title, i) => [i, { title: `File:${title}.jpg`, imageinfo: [{ thumburl: `https://wikimedia.example/${i}.jpg`, descriptionurl: `https://commons.wikimedia.org/wiki/File:${i}.jpg`, mime: 'image/jpeg', extmetadata: { ImageDescription: { value: concept } } }] }])) } });
      if (url.hostname === 'www.loc.gov') return jsonResponse({ results: titles.map((title, i) => ({ id: `https://www.loc.gov/item/${i}/`, title, image_url: [`https://loc.example/${i}.jpg`], subject: concept.split(' ') })) });
      return jsonResponse({ collection: { items: titles.map((title, i) => ({ data: [{ nasa_id: `NASA-${i}`, title, keywords: concept.split(' ') }], links: [{ href: `https://nasa.example/${i}.jpg`, render: 'image' }] })) } });
    },
  });
  assert.deepEqual([started, mixed.length, new Set(mixed.slice(0, 4).map(r => r.source))], [4, 3, new Set(['Openverse', 'Wikimedia Commons', 'Library of Congress'])]);

  const paged = new Map();
  await findRelevantImages({ word: 'unique-pagination-word', definition: 'A test meaning.' }, {
    provider: 'pexels', pexelsApiKey: 'test-key', aiScenes: false, extraQueries: ['unique pagination scene'], onlyExtraQueries: true, page: 2,
    fetchImpl: async u => { const url = new URL(u); paged.set(url.hostname, url); return jsonResponse({ photos: [], results: [], query: { pages: {} }, collection: { items: [] } }); },
  });
  assert.deepEqual([
    paged.get('api.pexels.com').searchParams.get('page'), paged.get('api.openverse.org').searchParams.get('page'),
    paged.get('commons.wikimedia.org').searchParams.get('gsroffset'), paged.get('www.loc.gov').searchParams.get('sp'),
    paged.get('images-api.nasa.gov').searchParams.get('page'),
  ], ['2', '2', '40', '2', '2']);

  const st1 = makeStorage(), st2 = makeStorage();
  saveImageProviderSettings({ provider: 'pexels', pexelsApiKey: ' local-key ', updatedAt: '2026-08-21T10:00:00.000Z' }, st1);
  assert.deepEqual(getImageProviderSettings(st1), { provider: 'pexels', pexelsApiKey: 'local-key', updatedAt: '2026-08-21T10:00:00.000Z' });
  const backup = getImageProviderBackupRecord(st1); assert.equal(backup.pexelsApiKey, undefined);
  restoreImageProviderBackupRecord(backup, st2); assert.deepEqual(getImageProviderSettings(st2), { ...backup, pexelsApiKey: '' });

  const st3 = makeStorage(), pexCalls = [];
  saveImageProviderSettings({ provider: 'pexels', pexelsApiKey: 'saved-device-key', updatedAt: '2026-08-21T10:00:00.000Z' }, st3, { silent: true });
  const pexFound = await findRelevantImages({ word: 'conquest', definition: 'A victory gained through force.' }, {
    storage: st3, aiScenes: false, extraQueries: ['soldier planting a flag on a captured ridge'], onlyExtraQueries: true, limit: 10,
    fetchImpl: async (u, o = {}) => {
      const url = new URL(u); pexCalls.push({ host: url.hostname, q: url.searchParams.get('query') || url.searchParams.get('q'), auth: o.headers?.Authorization || '' });
      return url.hostname === 'api.pexels.com' ? pexelsRes([{ url: 'https://www.pexels.com/photo/42/', photographer: 'A Photographer', alt: 'Soldier holding a flag', width: 1200, height: 800, src: { large: 'https://images.pexels.com/photos/42/large.jpeg' } }]) : jsonResponse({});
    },
  });
  assert.deepEqual([pexCalls.find(i => i.host === 'api.pexels.com')?.auth, pexCalls.find(i => i.host === 'api.pexels.com')?.q, pexFound.some(i => i.source === 'Pexels')], ['saved-device-key', 'soldier planting flag captured ridge', true]);

  const onlyQ = [];
  const onlyRes = await findRelevantImages({ word: 'ephemeral', definition: 'Lasting for a very short time.' }, {
    provider: 'pexels', pexelsApiKey: 'key', extraQueries: ['soap bubble popping in sunlight'], onlyExtraQueries: true, limit: 1,
    fetchImpl: async u => { const url = new URL(u); if (url.hostname === 'api.pexels.com') onlyQ.push(url.searchParams.get('query')); return pexelsRes([{ url: 'https://www.pexels.com/photo/77/', photographer: 'Test', alt: 'Soap bubble popping in sunlight', src: { large: 'https://images.pexels.com/photos/77/large.jpeg' } }]); },
  });
  assert.deepEqual([onlyQ, onlyRes[0].searchQuery], [['soap bubble popping sunlight'], 'soap bubble popping sunlight']);

  const usedUrl = 'https://images.example/used.jpg', freshUrl = 'https://images.example/fresh.jpg';
  const exclRes = await findRelevantImages({ word: 'augment', partOfSpeech: 'verb', definition: 'To increase; to make larger or supplement.' }, {
    excludeUrls: [usedUrl], extraQueries: ['inflating balloon'], onlyExtraQueries: true,
    fetchImpl: async () => openverseRes([{ title: 'Inflating balloon one', thumbnail: usedUrl, foreign_landing_url: 'https://source.example/used', tags: [{ name: 'inflating' }, { name: 'balloon' }], category: 'photograph' }, { title: 'Inflating balloon two', thumbnail: freshUrl, foreign_landing_url: 'https://source.example/fresh', tags: [{ name: 'inflating' }, { name: 'balloon' }], category: 'photograph' }]),
  });
  assert.deepEqual([exclRes.some(i => i.url === usedUrl), exclRes.some(i => i.url === freshUrl)], [false, true]);

  const hosts = [];
  withGlobals(t, { document: {}, fetch: async u => { hosts.push(new URL(u).hostname); return jsonResponse({ results: [], query: { pages: {} }, collection: { items: [] } }); } });
  await findRelevantImages({ word: 'renderer-transport-check', definition: 'A test object.' }, { aiScenes: false, validateImages: false, extraQueries: ['unusual transport check'], onlyExtraQueries: true });
  assert.ok(hosts.length > 0 && !hosts.includes('www.loc.gov'));
});

test('Gemini scene generation prompts, local object/curated shortcuts, caching, batching, retries, quotas, and disambiguation', async () => {
  let prompt = '';
  const bankScenes = await generateVisualScenesWithGemini({ word: 'bank', partOfSpeech: 'noun', definition: 'The land beside a river.' }, {
    storage: keyStorage('9'), imageCandidateBudget: 9,
    fetchImpl: async (_u, o) => { prompt = JSON.parse(o.body).contents[0].parts[0].text; return geminiResponse({ scenes: ['family relaxing beside grassy river at sunset', 'children walking along shallow river shoreline', 'fisherman standing beside muddy river under trees'] }); },
  });
  for (const re of [/Target word: bank/, /Exact selected definition: The land beside a river/, /5-16 concrete words/, /concrete physical object directly named by an unambiguous target/, /such as wrench/, /wrench or laptops/, /worker cutting a metal sheet/]) assert.match(prompt, re);
  assert.deepEqual(bankScenes, ['family relaxing beside grassy river at sunset', 'children walking along shallow river shoreline', 'fisherman standing beside muddy river under trees']);

  const wrench = { word: 'wrench', partOfSpeech: 'noun', definition: 'A metal tool used for gripping and turning nuts and bolts.' };
  const laptops = { word: 'laptops', partOfSpeech: 'noun', definition: 'Plural of laptop; portable computers small enough to use on the lap.' };
  const wrenchScenes = await generateVisualScenesWithGemini(wrench, { storage: keyStorage(), imageCandidateBudget: 6, fetchImpl: async () => geminiResponse({ scenes: ['wrench'] }) });
  assert.deepEqual([isPhysicalObjectSense(wrench), isPhysicalObjectSense(laptops), isConcreteVisualScene('wrench', wrench), isConcreteVisualScene('conquest', { word: 'conquest', partOfSpeech: 'noun', definition: 'A victory gained through force.' }), wrenchScenes, buildVisualSearchQueries(wrench)[0], buildVisualSearchQueries(laptops)[0]],
    [true, true, true, false, ['wrench', 'close up view of wrench'], 'wrench', 'laptops']);

  const localRes = await prepareImageScenes([wrench, { word: 'conquest', definition: 'A victory gained through force.' }], { storage: keyStorage(), fetchImpl: () => assert.fail('No API call') });
  assert.deepEqual([localRes.map(w => w.imageScenes.source), localRes[0].imageScenes.scenes], [['object', 'curated'], ['wrench', 'close up view of wrench']]);
  assert.deepEqual([buildVisualSceneDescriptions({ word: 'permanent', definition: 'Lasting forever, with no end.' }), buildVisualSceneDescriptions({ word: 'feeling', definition: 'An emotion or mood.' })], [[], []]);
  assert.ok(buildVisualSceneDescriptions({ word: 'disdain', definition: 'A feeling of contempt or scorn.' }).every(s => /curled lip|dismissive|rolling eyes/.test(s)));
  let batCalls = 0;
  const [bat] = await prepareImageScenes([{ word: 'bat', partOfSpeech: 'noun', definition: 'A wooden tool used to hit a ball in baseball.' }], { storage: keyStorage(), fetchImpl: async () => { batCalls++; return geminiResponse({ scenes: ['player swinging wooden club toward baseball', 'child hitting ball across a grassy field'] }); } });
  assert.deepEqual([batCalls, bat.imageScenes.source], [1, 'gemini']);

  const cacheSt = keyStorage(), cacheWord = { ...sense('cache'), sourceDefinition: 'An unfamiliar quality that requires careful visible interpretation.' };
  let cacheCalls = 0;
  const cacheFetch = async () => { cacheCalls++; return geminiResponse({ scenes: scenePair }); };
  const [prepared] = await prepareImageScenes([cacheWord], { storage: cacheSt, fetchImpl: cacheFetch });
  assert.deepEqual([prepared.definition, cacheWord.imageScenes], [cacheWord.definition, undefined]);
  const restarted = await import('../js/services/imageSearch.js?restart-image-cache');
  const [cached] = await restarted.prepareImageScenes([{ ...cacheWord, definition: 'A simpler learner wording.' }], { storage: cacheSt, fetchImpl: cacheFetch });
  assert.deepEqual(cached.imageScenes, prepared.imageScenes); assert.equal(cacheCalls, 1);
  await restarted.prepareImageScenes([{ ...cacheWord, sourceDefinition: 'An entirely different quality needing another visual.' }], { storage: cacheSt, fetchImpl: cacheFetch });
  assert.equal(cacheCalls, 2);
  const oldGen = { ...sense('oldgenerator'), imageScenes: { ...prepared.imageScenes, fingerprint: imageSenseFingerprint(sense('oldgenerator')), generatorVersion: '0' } };
  assert.equal(imageSceneRecordFor(oldGen, { storage: cacheSt }), null);
  await prepareImageScenes([oldGen], { storage: cacheSt, fetchImpl: cacheFetch }); assert.equal(cacheCalls, 3);

  const batchSt = keyStorage(), batches = [], bWords = Array.from({ length: 25 }, (_, i) => sense(`batch${i}`));
  const batchFetch = async (_u, o) => { const items = requestedSenses(o); batches.push(items); await new Promise(r => setTimeout(r, 1)); return geminiResponse({ items: items.map(i => ({ id: i.id, scenes: scenePair })) }); };
  const [bPrep, bSingle] = await Promise.all([prepareImageScenes(bWords, { storage: batchSt, fetchImpl: batchFetch, sceneBatchSize: 20 }), generateVisualScenesWithGemini(bWords[0], { storage: batchSt, fetchImpl: batchFetch })]);
  assert.deepEqual([batches.map(b => b.length), bPrep.every(w => w.imageScenes.scenes[0] === sceneA), bSingle], [[20, 5], true, scenePair]);
  const coalesced = await Promise.all([0, 1, 2].map(i => generateVisualScenesWithGemini(sense(`coalesce${i}`), { storage: batchSt, fetchImpl: batchFetch })));
  assert.deepEqual([batches.map(b => b.length), coalesced.every(s => s[0] === sceneA)], [[20, 5, 3], true]);

  const pWords = [0, 1, 2].map(i => sense(`partial${i}`)), pBatches = [], pSt = keyStorage();
  const pFetch = async (_u, o) => { const items = requestedSenses(o); pBatches.push(items.map(i => i.id)); return pBatches.length === 1 ? geminiResponse({ items: [{ id: items[0].id, scenes: scenePair }] }) : geminiResponse({ items: [{ id: items[0].id, scenes: scenePair }, { id: items[0].id, scenes: scenePair }, { id: items[1].id, scenes: scenePair }] }); };
  const pRes = await prepareImageScenes(pWords, { storage: pSt, fetchImpl: pFetch });
  assert.deepEqual([pBatches, Boolean(pRes[0].imageScenes), pRes[1].imageScenes, Boolean(pRes[2].imageScenes)], [[['sense-0', 'sense-1', 'sense-2'], ['sense-1', 'sense-2']], true, undefined, true]);
  assert.deepEqual([await generateVisualScenesWithGemini(pWords[1], { storage: pSt, fetchImpl: pFetch }), pBatches.length], [[], 2]);

  let quotaCalls = 0;
  const qFail = await prepareImageScenes(Array.from({ length: 25 }, (_, i) => sense(`quota${i}`)), { storage: keyStorage(), fetchImpl: async () => { quotaCalls++; return jsonResponse({ error: { message: 'Quota exhausted' } }, 429); } });
  assert.deepEqual([quotaCalls, qFail.every(w => !w.imageScenes)], [1, true]);

  const ctrl = new AbortController(), shSt = keyStorage(), shWord = sense('cancelledconsumer');
  let rel, shCalls = 0;
  const shFetch = async (_u, o) => { shCalls++; await new Promise(r => { rel = r; }); assert.equal(o.signal.aborted, false); return geminiResponse({ scenes: scenePair }); };
  const pDis = prepareImageScenes([shWord], { storage: shSt, fetchImpl: shFetch, signal: ctrl.signal });
  const pNeed = prepareImageScenes([shWord], { storage: shSt, fetchImpl: shFetch });
  ctrl.abort(); rel();
  const [, shRes] = await Promise.all([pDis, pNeed]);
  assert.deepEqual([shCalls, shRes[0].imageScenes.scenes[0]], [1, sceneA]);

  let dupCalls = 0;
  const dupSt = keyStorage();
  const [dupPrep] = await prepareImageScenes([sense('two-required')], { storage: dupSt, fetchImpl: async () => (++dupCalls === 1 ? geminiResponse({ scenes: [sceneA, sceneA.toUpperCase()] }) : geminiResponse({ scenes: scenePair })) });
  assert.deepEqual([dupCalls, dupPrep.imageScenes.scenes], [2, scenePair]);
  assert.equal(imageSceneRecordFor({ ...sense('invalid-single'), imageScenes: { ...dupPrep.imageScenes, fingerprint: imageSenseFingerprint(sense('invalid-single')), scenes: [sceneA] } }, { storage: dupSt, imageCandidateBudget: 6 }), null);

  const sibSt = keyStorage(), sibWords = [
    { word: 'sceneambiguity', partOfSpeech: 'noun', sourceDefinition: 'A notice or sign placed at an entrance.', definition: 'A posted message.', usageNote: 'A physical object.', labels: ['literal'] },
    { word: 'sceneambiguity', partOfSpeech: 'noun', definition: 'A supporting structure beneath a machine.' },
  ];
  const sibS = ['person mounting wooden notice beside entrance', 'mechanic fitting metal support beneath heavy machine'];
  const sibAlt = ['worker hanging a warning board outside doorway', 'engineer adjusting steel platform below a motor'];
  const sibBatches = [];
  const sibPrep = await prepareImageScenes(sibWords, {
    storage: sibSt,
    fetchImpl: async (_u, o) => { const items = requestedSenses(o); sibBatches.push(items); return sibBatches.length === 1 ? geminiResponse({ items: items.map(i => ({ id: i.id, scenes: [sibS[0], sibAlt[0]] })) }) : geminiResponse({ items: [{ id: items[0].id, scenes: [sibS[1], sibAlt[1]] }] }); },
  });
  assert.deepEqual([sibBatches.length, sibBatches[0][0].definition, sibBatches[0][0].learnerDefinition, sibBatches[0][0].usageNote, sibBatches[0][0].labels, sibBatches[1][0].avoidScenes, sibPrep.map(w => w.imageScenes.scenes[0])],
    [2, sibWords[0].sourceDefinition, sibWords[0].definition, sibWords[0].usageNote, ['literal'], [sibS[0], sibAlt[0]], sibS]);

  const promSt = keyStorage(), promWord = sense('prominent-contract');
  let promCalls = 0;
  const promFetch = async (_u, o) => {
    promCalls++; const txt = JSON.parse(o.body).contents[0].parts[0].text;
    assert.doesNotMatch(txt, /focus_classes/); assert.match(txt, /Distant, tiny, background-only or incidental targets are unsuitable/);
    return geminiResponse({ scenes: scenePair, contrasts: ['lone stone resting on dry sand'] });
  };
  const [promPrep] = await prepareImageScenes([promWord], { storage: promSt, fetchImpl: promFetch });
  const stored = new DriveSyncService(new MemoryStorage()).addWord(promPrep);
  const [promCached] = await prepareImageScenes([{ ...promWord, imageScenes: stored.imageScenes }], { storage: promSt, fetchImpl: promFetch });
  assert.deepEqual([promPrep.imageScenes.focus, promPrep.imageScenes.contrasts, stored.imageScenes.focus, promCached.imageScenes.focus, promCalls], [undefined, ['lone stone resting on dry sand'], undefined, undefined, 1]);
  assert.ok(imageClipPrompts(promCached).texts.every(txt => !txt.includes('focus_classes')));
});

test('feedback ranking, identity aliases, keyless cached scenes, budgets, rotation, cancellation, and deferred scoring', async () => {
  const rejUrl = 'https://images.example/Wrong.jpg';
  const meager = { word: 'meager', partOfSpeech: 'adjective', definition: 'lacking in quantity' };
  meager.imageFeedback = updateImageFeedback(meager, 'wrong', { url: rejUrl, searchQuery: 'tiny dinner portion' });
  meager.imageFeedback = updateImageFeedback(meager, 'more-like-this', { searchQuery: 'nearly empty dinner plate' });
  assert.deepEqual([imageFeedbackFor(meager).rejectedUrls, imageFeedbackFor(meager).preferredConcepts[0]], [[rejUrl], 'nearly empty dinner plate']);
  const meagerRes = await findRelevantImages(meager, { extraQueries: ['nearly empty dinner plate'], onlyExtraQueries: true, fetchImpl: async () => openverseRes([{ title: 'Nearly empty dinner plate', thumbnail: rejUrl, foreign_landing_url: 'https://source.example/wrong', tags: [{ name: 'empty' }, { name: 'plate' }] }, { title: 'Nearly empty dinner plate at home', thumbnail: 'https://images.example/good.jpg', foreign_landing_url: 'https://source.example/good', tags: [{ name: 'empty' }, { name: 'plate' }] }]) });
  assert.deepEqual([meagerRes.some(i => i.url === rejUrl), meagerRes.some(i => i.url.includes('good.jpg'))], [false, true]);

  const origFb = sense('feedback'), fbCands = [0, 1, 2].map(i => ({ url: `https://example.test/${i}.jpg`, sourceUrl: `https://example.test/source/${i}`, title: `Person balancing stones ${i}`, source: 'Example' }));
  const fbWord = { ...origFb, imageFeedback: updateImageFeedback(origFb, 'good', fbCands[2]) };
  assert.equal(rankImageCandidates(fbCands, fbWord, { concepts: ['person balancing stones'] })[0].url, fbCands[2].url);
  fbWord.imageFeedback = updateImageFeedback(fbWord, 'wrong', fbCands[2]);
  assert.deepEqual(rankImageCandidates([{ ...fbCands[2], url: 'https://example.test/resized.jpg' }], fbWord, { concepts: ['person balancing stones'] }), []);
  assert.equal(rankImageCandidates([fbCands[2]], { ...fbWord, definition: 'A changed meaning with different image requirements.' }, { concepts: ['person balancing stones'] }).length, 1);

  const foxPrompt = 'running fox across meadow';
  const standing = { url: 'https://images.pexels.com/photos/73101/pexels-photo-73101.jpeg?w=350&h=200', sourceUrl: 'https://www.pexels.com/photo/standing-fox-73101/', title: 'Fox standing in meadow', source: 'Pexels', searchQuery: foxPrompt };
  const running = { url: 'https://images.pexels.com/photos/73102/pexels-photo-73102.jpeg?w=350&h=200', sourceUrl: 'https://www.pexels.com/photo/running-fox-73102/', title: 'Fox running across meadow', source: 'Pexels', searchQuery: foxPrompt };
  const foxWord = { ...sense('fox-feedback'), imageFeedback: updateImageFeedback(sense('fox-feedback'), 'wrong', standing) };
  const resized = { ...standing, url: standing.url.replace('w=350&h=200', 'w=900'), sourceUrl: '' };
  assert.deepEqual([rankImageCandidates([resized, running], foxWord, { concepts: [foxPrompt] }), foxWord.imageFeedback.preferredConcepts], [[running], []]);
  foxWord.imageFeedback = updateImageFeedback(foxWord, 'good', resized);
  assert.deepEqual([foxWord.imageFeedback.rejectedUrls, rankImageCandidates([standing], foxWord, { concepts: [foxPrompt] }).length], [[], 1]);
  foxWord.imageFeedback = updateImageFeedback(foxWord, 'wrong', standing);
  assert.deepEqual(foxWord.imageFeedback.goodUrls, []);

  const qRej = { url: 'https://photos.example/image?id=fox-standing', title: 'Fox standing across meadow', source: 'Pexels' };
  const qAlt = { url: 'https://photos.example/image?id=fox-running', title: 'Fox running across meadow', source: 'Pexels' };
  assert.deepEqual(rankImageCandidates([qRej, qAlt], { ...sense('query-image-identity'), imageFeedback: updateImageFeedback(sense('query-image-identity'), 'wrong', qRej) }, { concepts: ['fox running meadow'] }), [qAlt]);
  const legPhoto = { url: 'https://images.pexels.com/photos/73103/new.jpeg?w=400', title: 'Person balancing stones', source: 'Pexels' };
  const legOrig = { ...sense('legacy-rejection'), imageRejectedUrls: ['https://images.pexels.com/photos/73103/old.jpeg?w=100'] };
  assert.equal(rankImageCandidates([legPhoto], { ...legOrig, imageFeedback: updateImageFeedback(legOrig, 'good', legPhoto) }, { concepts: ['person balancing stones'] }).length, 1);

  const rejPrompt = 'fox running through unique rejection meadow', rejReq = [];
  const rejWord = { word: 'run', partOfSpeech: 'verb', definition: 'Move quickly on foot.' };
  rejWord.imageFeedback = updateImageFeedback(rejWord, 'wrong', { url: 'https://images.pexels.com/photos/73104/preview.jpeg?w=200', searchQuery: rejPrompt });
  const rejFound = await findRelevantImages(rejWord, {
    aiScenes: false, validateImages: false, provider: 'pexels', pexelsApiKey: 'test-rejection-key', extraQueries: [rejPrompt], onlyExtraQueries: true,
    fetchImpl: async v => { const u = new URL(v); if (u.hostname !== 'api.pexels.com') return jsonResponse({}); rejReq.push(u.searchParams.get('query')); return pexelsRes([{ id: 73104, url: 'https://www.pexels.com/photo/standing-fox-73104/', alt: 'Fox standing still in unique rejection meadow', src: { medium: 'https://images.pexels.com/photos/73104/preview.jpeg?w=500' } }, { id: 73105, url: 'https://www.pexels.com/photo/running-fox-73105/', alt: 'Fox running through unique rejection meadow', src: { medium: 'https://images.pexels.com/photos/73105/preview.jpeg?w=500' } }]); },
  });
  assert.deepEqual([rejReq, rejFound.map(i => i.sourceUrl)], [[rejPrompt], ['https://www.pexels.com/photo/running-fox-73105/']]);

  let poolLoads = 0;
  const poolFound = await findRelevantImages(sense('widepool'), {
    aiScenes: false, extraQueries: ['unique pool river bank scene'], onlyExtraQueries: true, limit: 1,
    fetchImpl: async () => openverseRes(Array.from({ length: 40 }, (_, i) => ({ title: i === 2 ? 'Unique pool river bank scene' : `River bank ${i}`, thumbnail: `https://pool.test/${i}.jpg`, foreign_landing_url: `https://pool.test/source/${i}`, tags: ['river', 'bank'] }))),
    loadImage: async () => { poolLoads++; return true; },
  });
  assert.equal(poolFound[0].url, 'https://pool.test/2.jpg'); assert.ok(poolLoads <= 2);

  let noAiCalls = 0;
  const noAiFetch = async u => { if (String(u).includes('generativelanguage.googleapis.com')) { noAiCalls++; assert.fail('No Gemini'); } return openverseRes([]); };
  const [noAiPrep] = await prepareImageScenes([sense('no-paid-scenes')], { aiScenes: false, storage: keyStorage(), fetchImpl: noAiFetch });
  await findRelevantImages(noAiPrep, { aiScenes: false, storage: keyStorage(), fetchImpl: noAiFetch, validateImages: false });
  assert.deepEqual([noAiPrep.imageScenes, noAiCalls], [undefined, 0]);

  const noUpReqs = [];
  const noUp = await findRelevantImages(sense('no-image-uploads'), {
    storage: keyStorage(), aiScenes: false, semanticRerank: true, onlyExtraQueries: true, extraQueries: ['person carrying heavy bags'], provider: 'pexels', pexelsApiKey: 'no-image-uploads-key', validateImages: false,
    fetchImpl: async (v, o) => { const u = new URL(v); noUpReqs.push(u); assert.deepEqual([u.hostname, o?.body], ['api.pexels.com', undefined]); return pexelsRes([0, 1, 2].map(i => ({ url: `https://no-image-upload.test/${i}`, alt: 'A person carrying bags', src: { medium: `https://no-image-upload.test/${i}.jpg` } }))); },
  });
  assert.deepEqual([noUp.length, noUpReqs.length], [3, 1]);

  const bankMod = await import('../js/services/imageSearch.js?bank-polysemy');
  const bankSt = keyStorage(), bankWords = [{ word: 'bank', partOfSpeech: 'noun', definition: 'The land beside a river.' }, { word: 'bank', partOfSpeech: 'noun', definition: 'A financial institution that holds money.' }];
  const bankS = ['fisherman resting beside a winding river', 'customer depositing cash with office teller'];
  let bankCalls = 0;
  const bankPrep = await bankMod.prepareImageScenes(bankWords, {
    storage: bankSt,
    fetchImpl: async (_u, o) => { bankCalls++; const items = requestedSenses(o); assert.deepEqual([items[0].otherDefinitions, items[1].otherDefinitions], [[bankWords[1].definition], [bankWords[0].definition]]); return geminiResponse({ items: items.map((i, idx) => ({ id: i.id, scenes: [bankS[idx], idx ? 'teller handing coins across a service counter' : 'children skipping stones beside a winding river'] })).reverse() }); },
  });
  assert.deepEqual([bankCalls, bankPrep.map(w => w.imageScenes.scenes[0])], [1, bankS]);
  for (const [idx, w] of bankPrep.entries()) {
    const qs = [];
    const f = async u => { assert.equal(String(u).includes('generativelanguage.googleapis.com'), false); const p = new URL(u); qs.push(p.searchParams.get('query') || p.searchParams.get('q') || p.searchParams.get('gsrsearch')); return jsonResponse({}); };
    await bankMod.findRelevantImages(w, { aiScenes: false, storage: bankSt, fetchImpl: f, validateImages: false });
    await bankMod.findRelevantImages(bankWords[idx], { aiScenes: false, storage: bankSt, fetchImpl: f, validateImages: false });
    assert.deepEqual([...new Set(qs)], bankPrep[idx].imageScenes.scenes.map(compactVisualSearchQuery));
  }

  const abortCtrl = new AbortController(), abortSigs = [];
  const abortPending = findRelevantImages(sense('cancel-providers'), { aiScenes: false, signal: abortCtrl.signal, extraQueries: ['cancel provider photo probe'], onlyExtraQueries: true, fetchImpl: async (_u, o) => { abortSigs.push(o.signal); return new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(new DOMException('Cancelled', 'AbortError')), { once: true })); } });
  abortCtrl.abort();
  assert.deepEqual(await abortPending, []); assert.ok(abortSigs.length > 0 && abortSigs.every(s => s.aborted));
  assert.deepEqual(await findRelevantImages(sense('already-cancelled'), { signal: abortCtrl.signal, fetchImpl: () => assert.fail('No cancelled network') }), []);

  const threeSt = keyStorage('9'), threeS = [...scenePair, 'child arranging pebbles beside a garden pond'], threeReqs = [];
  const [threeWord] = await prepareImageScenes([sense('three-per-scene')], { storage: threeSt, fetchImpl: async () => geminiResponse({ scenes: threeS }) });
  const threeFound = await findRelevantImages(threeWord, {
    storage: threeSt, aiScenes: false, provider: 'pexels', pexelsApiKey: 'synthetic', limit: 45, validateImages: false,
    fetchImpl: async v => { const u = new URL(v); threeReqs.push(u); assert.deepEqual([u.hostname, u.searchParams.get('per_page')], ['api.pexels.com', '3']); const i = threeS.map(compactVisualSearchQuery).indexOf(u.searchParams.get('query')); assert.ok(i >= 0); return pexelsRes(Array.from({ length: 30 }, (_, j) => ({ url: `https://pexels.test/three/${i}/${j}`, alt: `${threeS[i]} frame ${j}`, src: { medium: `https://photos.test/three/${i}/${j}.jpg` } }))); },
  });
  assert.deepEqual([threeReqs.length, threeFound.length, threeS.map(s => threeFound.filter(i => i.visualScene === s).length)], [3, 9, [3, 3, 3]]);

  const fbQs = ['first prompt unique stock sample', 'second prompt empty stock sample'], fbReqs = [];
  const fbRes = await findRelevantImages(sense('per-scene-fallback'), {
    aiScenes: false, onlyExtraQueries: true, extraQueries: fbQs, imageCandidateBudget: 6, provider: 'pexels', pexelsApiKey: 'synthetic', limit: 45, validateImages: false,
    fetchImpl: async v => { const u = new URL(v), q = u.searchParams.get('query') || u.searchParams.get('q') || u.searchParams.get('gsrsearch'); fbReqs.push({ host: u.hostname, q }); if (u.hostname === 'api.pexels.com') return pexelsRes(q === fbQs[0] ? Array.from({ length: 40 }, (_, i) => ({ url: `https://pexels.test/fallback/${i}`, alt: `${fbQs[0]} frame ${i}`, src: { medium: `https://photos.test/fallback/${i}.jpg` } })) : []); return u.hostname === 'api.openverse.org' ? openverseRes(Array.from({ length: 15 }, (_, i) => ({ thumbnail: `https://fallback.test/${i}.jpg`, foreign_landing_url: `https://fallback.test/source/${i}`, title: `${fbQs[1]} frame ${i}` }))) : jsonResponse({}); },
  });
  assert.equal(fbRes.length, 6);
  assert.ok(fbReqs.some(r => r.host === 'api.openverse.org' && r.q === fbQs[1]) && fbReqs.filter(r => r.host !== 'api.pexels.com').every(r => r.q === fbQs[1]));

  const sameCap = await findRelevantImages(sense('stock-captions'), { aiScenes: false, onlyExtraQueries: true, extraQueries: ['identical caption unique stock photos'], provider: 'pexels', pexelsApiKey: 'synthetic', limit: 45, validateImages: false, fetchImpl: async v => { assert.equal(new URL(v).hostname, 'api.pexels.com'); return pexelsRes(Array.from({ length: 15 }, (_, i) => ({ url: `https://pexels.test/same-caption/${i}`, alt: 'A person outside', src: { medium: `https://photos.test/same-caption/${i}.jpg` } }))); } });
  assert.equal(sameCap.length, 3);

  const klSt = keyStorage(), klWord = { word: 'in front of', partOfSpeech: 'preposition', definition: 'Positioned ahead of another object.' };
  const [klPrep] = await prepareImageScenes([klWord], { storage: klSt, fetchImpl: async () => geminiResponse({ scenes: ['person standing before a parked bus', 'cyclist waiting ahead of a delivery truck'] }) });
  klSt.setItem('keepvocab_gemini_live_key_v1', '');
  const [klReuse] = await prepareImageScenes([klPrep], { storage: klSt, fetchImpl: () => assert.fail('No Gemini without key') });
  assert.deepEqual([klPrep.imageScenes.scenes.length, klReuse.imageScenes.scenes], [2, klPrep.imageScenes.scenes]);
  const klQs = [];
  await findRelevantImages(klPrep, { storage: klSt, validateImages: false, provider: 'pexels', pexelsApiKey: 'synthetic-pexels-key', fetchImpl: async v => { const u = new URL(v); assert.ok(!u.hostname.includes('generativelanguage')); klQs.push(u.searchParams.get('query') || u.searchParams.get('q') || u.searchParams.get('gsrsearch')); return jsonResponse({ photos: [], results: [], query: { pages: {} }, collection: { items: [] } }); } });
  assert.deepEqual([klQs.length, [...new Set(klQs)]], [10, klPrep.imageScenes.scenes.map(compactVisualSearchQuery)]);

  const balWord = { word: 'balancedretrievalprobe', partOfSpeech: 'noun', definition: 'The activity of imparting and acquiring skills.' };
  for (const st of [keyStorage(), makeStorage()]) {
    const reqs = [];
    const res = await findRelevantImages(balWord, { storage: st, imageCandidateBudget: 6, aiScenes: false, provider: 'pexels', pexelsApiKey: 'synthetic-balance-key', limit: 45, validateImages: false, refresh: true, fetchImpl: async v => { const u = new URL(v); assert.deepEqual([u.hostname, u.searchParams.get('per_page')], ['api.pexels.com', '3']); const q = u.searchParams.get('query'); reqs.push(q); const br = q === balWord.word ? 'word' : 'meaning'; return pexelsRes(Array.from({ length: 15 }, (_, i) => ({ id: `${br}-${i}`, url: `https://balance.test/${br}/${i}`, alt: `${q} frame ${i}`, src: { medium: `https://balance.test/${br}/${i}.jpg` } }))); } });
    if (reqs.length) assert.deepEqual([...new Set(reqs)], ['balancedretrievalprobe', 'the activity of imparting and acquiring skills']);
    assert.deepEqual([res.length, res.filter(r => r.retrievalQueryType === 'word').length, res.filter(r => r.retrievalQueryType === 'meaning').length], [6, 3, 3]);
  }

  const fourQs = ['first', 'second', 'third', 'fourth'].map(n => `four prompt budget scene ${n}`), fourReqs = [];
  const runFour = page => findRelevantImages(sense('four-prompts'), { aiScenes: false, onlyExtraQueries: true, extraQueries: fourQs, page, limit: 100, imageCandidateBudget: 9, provider: 'pexels', pexelsApiKey: 'four-prompt-key', validateImages: false, fetchImpl: async v => { const u = new URL(v); fourReqs.push(u); assert.deepEqual([u.hostname, u.searchParams.get('per_page')], ['api.pexels.com', '3']); const s = fourQs.indexOf(u.searchParams.get('query')); return pexelsRes([0, 1, 2].map(i => ({ url: `https://four-prompts.test/${page}/${s}/${i}`, alt: 'Different photographs sharing an alt caption', src: { medium: `https://four-prompts.test/${page}/${s}/${i}.jpg` } }))); } });
  const [f1, f2] = [await runFour(1), await runFour(2)];
  assert.deepEqual([fourQs.map(q => f1.filter(i => i.visualScene === q).length), fourQs.map(q => f2.filter(i => i.visualScene === q).length), fourReqs.length], [[3, 2, 2, 2], [2, 3, 2, 2], 8]);

  const tenQs = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'].map(n => `prompt rotation scene ${n}`);
  for (const page of [1, 2]) {
    const reqs = [];
    const found = await findRelevantImages(sense('ten-prompts'), { aiScenes: false, onlyExtraQueries: true, extraQueries: tenQs, page, limit: 100, imageCandidateBudget: 9, provider: 'pexels', pexelsApiKey: 'ten-prompt-key', validateImages: false, fetchImpl: async v => { const u = new URL(v); reqs.push(u.searchParams.get('query')); assert.deepEqual([u.hostname, u.searchParams.get('per_page')], ['api.pexels.com', '1']); const s = tenQs.indexOf(u.searchParams.get('query')); return pexelsRes([{ url: `https://ten-prompts.test/${page}/${s}`, alt: 'Prominent subject', src: { medium: `https://ten-prompts.test/${page}/${s}.jpg` } }]); } });
    assert.deepEqual([found.length, reqs.length, reqs.includes(tenQs[page === 1 ? 9 : 0]), new Set(found.map(i => i.visualScene)).size], [9, 9, false, 9]);
  }

  let dedupReqs = 0;
  const dedupFound = await findRelevantImages(sense('query-dedup'), { aiScenes: false, onlyExtraQueries: true, extraQueries: ['a person lifting a heavy box', 'person lifting heavy box'], provider: 'pexels', pexelsApiKey: 'query-dedup-key', limit: 9, validateImages: false, fetchImpl: async v => { const u = new URL(v); dedupReqs++; assert.deepEqual([u.hostname, u.searchParams.get('query')], ['api.pexels.com', 'person lifting heavy box']); return pexelsRes([0, 1, 2].map(i => ({ url: `https://query-dedup.test/${i}`, alt: 'A person lifting a box', src: { medium: `https://query-dedup.test/${i}.jpg` } }))); } });
  assert.deepEqual([dedupFound.length, dedupReqs], [3, 1]);

  const b3St = keyStorage('3'), b3Word = { word: 'scoringprobe', definition: 'A curved piece of wood', sourceDefinition: 'A thin wooden piece bent into an arc' }, b3Reqs = [];
  const b3Imgs = await findRelevantImages(b3Word, { storage: b3St, validateImages: false, provider: 'pexels', pexelsApiKey: 'synthetic', fetchImpl: async v => { const u = new URL(v); if (u.hostname === 'generativelanguage.googleapis.com') assert.fail('No Gemini'); if (u.hostname !== 'api.pexels.com') return jsonResponse({}); b3Reqs.push(u.searchParams.get('query')); return pexelsRes(b3Reqs.length === 1 ? [0, 1, 2].map(i => ({ url: `https://budget.test/refill/${i}`, alt: 'A photo', src: { medium: `https://budget.test/refill/${i}.jpg` } })) : []); } });
  assert.deepEqual([b3Reqs, b3Imgs.length, new Set(b3Imgs.map(i => i.url)).size, b3Imgs.every(i => i.retrievalQueryType === 'word')], [[b3Word.word, b3Word.sourceDefinition.toLowerCase()], 3, 3, true]);

  const bsSt = keyStorage(), bsWord = sense('budget-setting'), bsGen = [];
  const bsFetch = async (v, r) => { const u = new URL(v); if (u.hostname === 'generativelanguage.googleapis.com') { const cnt = Number(JSON.parse(r.body).contents[0].parts[0].text.match(/Return exactly ([123]) distinct valid scene/)[1]); bsGen.push(cnt); return geminiResponse({ scenes: threeS.slice(0, cnt) }); } assert.equal(u.hostname, 'api.pexels.com'); const idx = threeS.map(compactVisualSearchQuery).indexOf(u.searchParams.get('query')); return pexelsRes([0, 1, 2].map(i => ({ url: `https://budget.test/${idx}/${i}`, alt: 'A photo', src: { medium: `https://budget.test/${idx}/${i}.jpg` } }))); };
  for (const budget of [6, 9, 6]) {
    bsSt.setItem('keepvocab_image_candidate_budget', String(budget));
    const imgs = await findRelevantImages(bsWord, { storage: bsSt, fetchImpl: bsFetch, validateImages: false, provider: 'pexels', pexelsApiKey: 'synthetic' });
    assert.deepEqual([imgs.length, new Set(imgs.map(i => i.visualScene)).size], [budget, budget / 3]);
  }
  assert.deepEqual(bsGen, [2, 3]);

  const session = createImageScoringSession(), loadedUrls = [];
  const defCands = await findRelevantImages({ word: 'uninstalledsearchprobe', definition: 'A pale green frog with long toes' }, {
    imageCandidateBudget: 9, imageScoringSession: session, deferImageScoring: true, aiScenes: false, provider: 'pexels', pexelsApiKey: 'synthetic',
    fetchImpl: async v => { const u = new URL(v); assert.equal(u.hostname, 'api.pexels.com'); const q = u.searchParams.get('query'); return pexelsRes(Array.from({ length: 5 }, (_, i) => ({ url: `https://progress.test/${encodeURIComponent(q)}/${i}`, alt: 'A photo', src: { medium: `https://progress.test/${encodeURIComponent(q)}/${i}.jpg` } }))); },
    loadImage: async v => { loadedUrls.push(v); return true; },
  });
  assert.deepEqual([defCands.length, loadedUrls.length, defCands.filter(i => i.ml?.screening === 'pending').length], [9, 3, 6]);
  const counts = [];
  await new Promise(resolve => session.subscribe(defCands.at(-1).ml.reviewJob, imgs => { counts.push(imgs.filter(i => i.ml?.screening !== 'pending').length); if (counts.at(-1) === 9) resolve(); }));
  assert.deepEqual([counts, loadedUrls.length], [[4, 5, 6, 7, 8, 9], 9]);
  session.clear();
});
