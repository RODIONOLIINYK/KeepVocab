import test from 'node:test';
import assert from 'node:assert/strict';
import { mountImageReview } from '../js/components/ImageReview.js';
import {
  activeImageResultCandidates, activeImageSearchQueries, groupWordCards, imageUrlsUsedByOtherWords,
  nextImageSuggestionState, remainingImageCandidates, renderLibraryView, reusedImageUrls, reviewedImagePatch,
} from '../js/components/LibraryView.js';
import { renderVisualMatchMode } from '../js/components/VisualMatchMode.js';
import { imageSenseFingerprint } from '../js/services/imageSearch.js';
import { driveSync } from '../js/services/driveSync.js?v=18908';
import { CLIP_TAG } from '../js/ml/clipConfig.js';
import { canAutoSelectImage } from '../js/services/imagePolicy.js';
import { withGlobals, makeStorage } from './helpers/testEnv.mjs';

class ReviewContainer {
  innerHTML = '';
  listeners = new Set();
  addEventListener(type, cb) { if (type === 'keydown') { this.keyHandler = cb; return; } assert.equal(type, 'click'); this.listeners.add(cb); }
  removeEventListener(type, cb) { if (type === 'keydown') { this.keyHandler = null; return; } this.listeners.delete(cb); }
  contains() { return true; }
  click(action, index = 0, candidateIndex = 0) {
    const btn = { dataset: { imageReviewAction: action, imageReviewIndex: String(index), imageReviewCandidate: String(candidateIndex) } };
    return Promise.all([...this.listeners].map(cb => cb({ target: { closest: () => btn } })));
  }
}

class LibraryContainer {
  controls = new Map();
  markup = '';
  set innerHTML(v) { this.markup = v; this.controls.clear(); }
  get innerHTML() { return this.markup; }
  control(key, dataset = {}) {
    if (!this.controls.has(key)) this.controls.set(key, {
      dataset, value: '', textContent: '', listeners: {},
      addEventListener(type, cb) { this.listeners[type] = cb; },
      scrollIntoView() {},
      querySelector: sel => (sel === 'img' ? { complete: true, naturalWidth: 300, getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 }) } : null),
    });
    return this.controls.get(key);
  }
  querySelector(sel) { return sel.startsWith('#') && this.markup.includes(`id="${sel.slice(1)}"`) ? this.control(sel) : null; }
  querySelectorAll(sel) {
    if (!['[data-edit-word]', '[data-library-image]', '[data-image-concept]'].includes(sel)) return [];
    const attr = sel.slice(1, -1), prop = attr.slice(5).replace(/-([a-z])/g, (_, l) => l.toUpperCase());
    return [...this.markup.matchAll(new RegExp(`${attr}="([^"]*)"`, 'g'))].map(m => this.control(`${attr}:${m[1]}`, { [prop]: m[1] }));
  }
  click(sel, index = 0) {
    const btn = sel.startsWith('#') ? this.querySelector(sel) : this.querySelectorAll(sel)[index];
    assert.ok(btn?.listeners.click, `${sel} has a click handler`);
    return btn.listeners.click({ currentTarget: btn });
  }
}

const img = id => ({ url: `https://images.example/${id}.jpg`, thumbnailUrl: `https://images.example/${id}-thumb.jpg`, sourceUrl: `https://sources.example/${id}`, attribution: 'Photographer', license: 'CC BY', searchQuery: 'specific visible scene' });
const word = (id, hasImage = true) => ({ id, word: `word ${id}`, definition: `The exact full meaning for ${id}.`, imageUrl: hasImage ? img(id).url : '', imageSourceUrl: hasImage ? img(id).sourceUrl : '', lastRecalledAt: '2026-10-20T12:00:00Z', recallStats: { correct: 9, attempts: 10 }, imageFeedback: { goodUrls: [], rejectedUrls: [] } });
const patchDriveSync = (t, overrides) => {
  const prev = Object.entries(overrides).map(([k, v]) => { const old = driveSync[k]; driveSync[k] = v; return [k, old]; });
  t.after(() => { for (const [k, old] of prev) driveSync[k] = old; });
};

function installLibraryEditor(t, prompt, count = 2, beforePhotoResponse = null) {
  withGlobals(t, { localStorage: makeStorage(), window: { innerWidth: 1000, innerHeight: 1000 } });
  const item = { id: 'running', word: 'run', partOfSpeech: 'verb', definition: 'Move quickly on foot.', monthYear: 'October 2026', imageCustomConcept: prompt };
  const patches = [], requests = [];
  patchDriveSync(t, {
    getActiveNotebook: () => 'October 2026 Vocabulary', getWords: () => [item], getWordsByMonthYear: () => [item], getMonthlyArchives: () => [],
    updateWord: (id, patch) => { assert.equal(id, item.id); patches.push(patch); Object.assign(item, patch); },
  });
  withGlobals(t, {
    fetch: async value => {
      const u = new URL(value);
      requests.push({ host: u.hostname, prompt: u.searchParams.get('q'), page: u.searchParams.get('page') });
      if (u.hostname === 'api.openverse.org') await beforePhotoResponse?.();
      return {
        ok: true,
        json: async () => (u.hostname === 'api.openverse.org' ? {
          results: Array.from({ length: count }, (_, i) => ({
            title: (i ? 'Running fox leaping through meadow' : 'Fox standing beside running stream in meadow') + (count > 2 ? ` frame ${i}` : ''),
            thumbnail: `https://library-feedback.test/${encodeURIComponent(prompt)}/${i}.jpg`,
            foreign_landing_url: `https://library-feedback.test/${encodeURIComponent(prompt)}/source/${i}`,
            tags: [{ name: 'running' }, { name: 'fox' }], category: 'photograph',
          })),
        } : {}),
      };
    },
  });
  const container = new LibraryContainer();
  renderLibraryView(container);
  return { word: item, container, requests, patches };
}

async function finishLibrarySearch(container) {
  for (let i = 0; i < 20; i++) { if (!container.innerHTML.includes('image-suggestion-loading')) return; await new Promise(setImmediate); }
  assert.fail('image search did not finish');
}

test('review requires explicit decisions, applies image metadata cleanly, excludes visited/reserved photos, and handles concurrency', async () => {
  const c1 = new ReviewContainer(), source = [word('first'), word('second', false)], saved = structuredClone(source), applied = [];
  mountImageReview(c1, source, { onApply: rows => applied.push(rows), findImages: async () => [img('new')] });
  await c1.click('apply'); assert.equal(applied.length, 0);
  await c1.click('next', 0); assert.match(c1.innerHTML, /new-thumb\.jpg/);
  await c1.click('apply'); assert.equal(applied.length, 0);
  await c1.click('keep', 0); await c1.click('skip', 1); assert.equal(applied.length, 0);
  await c1.click('apply'); assert.equal(applied.length, 1);
  assert.deepEqual([applied[0][0].imageUrl, applied[0][0].imageAttribution, applied[0][0].lastRecalledAt], [img('new').url, 'Photographer', saved[0].lastRecalledAt]);
  assert.deepEqual(applied[0][0].recallStats, saved[0].recallStats);
  assert.deepEqual(applied[0][0].imageFeedback, saved[0].imageFeedback);
  assert.deepEqual(applied[0][1], saved[1]);
  applied[0][0].recallStats.correct = 0; assert.deepEqual(source, saved);

  const c2 = new ReviewContainer(), calls = [], third = img('third');
  mountImageReview(c2, [word('first'), word('second')], {
    findImages: async (_w, opts) => { calls.push(opts); return calls.length === 1 ? [img('second'), { ...third, sourceUrl: img('second').sourceUrl }, third] : [third, img('fourth')]; },
  });
  await c2.click('next', 0);
  assert.ok([img('first').url, img('second').url, img('second').sourceUrl].every(u => calls[0].excludeUrls.includes(u)));
  assert.match(c2.innerHTML, /third-thumb\.jpg/);
  await c2.click('next', 0);
  assert.equal(calls[1].page, 2); assert.ok(calls[1].excludeUrls.includes(third.url));
  assert.match(c2.innerHTML, /fourth-thumb\.jpg/);

  const c3 = new ReviewContainer();
  const withScenes = { ...word('scene', false), sourceDefinition: 'A formal warning of an upcoming change.', imageScenes: { scenes: ['tenant reading eviction letter beside apartment doorway'] } };
  mountImageReview(c3, [withScenes], { findImages: async (item, opts) => { assert.equal(item.sourceDefinition, withScenes.sourceDefinition); assert.deepEqual(item.imageScenes, withScenes.imageScenes); assert.notEqual(opts.aiScenes, false); return [img('scene')]; } });
  await c3.click('next'); assert.match(c3.innerHTML, /scene-thumb\.jpg/);

  const c4 = new ReviewContainer(), resolvers = [], progress = [];
  mountImageReview(c4, [word('first', false), word('second', false)], { findImages: () => new Promise(r => resolvers.push(r)), onProgress: s => progress.push(s) });
  const p0 = c4.click('next', 0), p1 = c4.click('next', 1);
  resolvers[0]([img('shared')]); await p0; resolvers[1]([img('shared')]); await p1;
  assert.match(c4.innerHTML, /No different image found/);
  await c4.click('keep-all'); assert.deepEqual([progress.at(-1).kept, progress.at(-1).skipped], [1, 1]);
});

test('keep-all, skip, cancel/destroy, search errors, HTML escaping, and inline data URLs behave safely', async () => {
  const c1 = new ReviewContainer(), applied = [], prog = [];
  mountImageReview(c1, [word('first'), word('second', false), word('third')], { onApply: r => applied.push(r), onProgress: v => prog.push(v) });
  await c1.click('skip', 2); await c1.click('keep-all');
  assert.deepEqual([prog.at(-1).kept, prog.at(-1).skipped, prog.at(-1).pending, applied.length], [1, 2, 0, 0]);
  await c1.click('apply'); assert.equal(applied.length, 1);

  const c2 = new ReviewContainer(); let keepApplied;
  mountImageReview(c2, [word('first')], { onApply: v => { keepApplied = v; }, findImages: async () => [img('new')] });
  await c2.click('keep'); await c2.click('next'); await c2.click('apply');
  assert.equal(keepApplied[0].imageUrl, img('first').url);
  await c2.click('skip'); assert.match(c2.innerHTML, /Current image kept/);
  await c2.click('apply'); assert.deepEqual(keepApplied, [word('first')]);

  const c3 = new ReviewContainer(), originals = [word('new', false), word('existing')];
  const prepared = originals.map((item, i) => ({ ...item, definition: 'An improved learner explanation.', imageUrl: img(`proposal-${i}`).url, imageSourceUrl: img(`proposal-${i}`).sourceUrl }));
  let skipApplied;
  mountImageReview(c3, prepared, { originalWords: originals, onApply: v => { skipApplied = v; } });
  await c3.click('skip', 0); await c3.click('skip', 1); await c3.click('keep-all'); await c3.click('apply');
  assert.deepEqual([skipApplied[0].imageUrl, skipApplied[0].imageSourceUrl, skipApplied[1].imageUrl, skipApplied[1].imageSourceUrl, skipApplied[0].definition, prepared[0].imageUrl],
    ['', '', originals[1].imageUrl, originals[1].imageSourceUrl, prepared[0].definition, img('proposal-0').url]);
  assert.deepEqual(skipApplied[0].imageFeedback, originals[0].imageFeedback);

  for (const cancel of [false, true]) {
    const c = new ReviewContainer(); let resolve, signal, cancellations = 0;
    const ctrl = mountImageReview(c, [word('first')], { onCancel: () => cancellations++, findImages: (_w, o) => { signal = o.signal; return new Promise(r => { resolve = r; }); } });
    const pending = c.click('next');
    if (cancel) await c.click('cancel'); else ctrl.destroy();
    const markup = c.innerHTML;
    assert.equal(signal.aborted, true);
    resolve([img('late')]); await pending;
    assert.deepEqual([c.innerHTML, c.listeners.size, cancellations], [markup, 0, cancel ? 1 : 0]);
  }

  const cErr = new ReviewContainer(); let errApplied;
  mountImageReview(cErr, [word('first'), word('second')], { findImages: async () => { throw new Error('offline'); }, onApply: v => { errApplied = v; } });
  await cErr.click('next', 0); assert.match(cErr.innerHTML, /Images are unavailable right now/);
  await cErr.click('skip', 0); await cErr.click('keep', 1); await cErr.click('apply');
  assert.equal(errApplied.length, 2);

  const cEsc = new ReviewContainer();
  mountImageReview(cEsc, [{ ...word('<script>'), definition: '<img onerror="steal()">', imageSourceUrl: 'javascript:alert(1)', imageAttribution: '<svg/onload=alert(1)>' }]);
  assert.match(cEsc.innerHTML, /&lt;script&gt;/); assert.match(cEsc.innerHTML, /&lt;img onerror=&quot;steal\(\)&quot;&gt;/);
  assert.doesNotMatch(cEsc.innerHTML, /href="javascript:/); assert.match(cEsc.innerHTML, /loading="eager"/);

  const cData = new ReviewContainer(), dataUrl = 'data:image/webp;base64,AAAA'; let dataSaved;
  mountImageReview(cData, [{ ...word('upload'), imageUrl: dataUrl, imageSourceUrl: dataUrl }], { onApply: r => { dataSaved = r; } });
  assert.match(cData.innerHTML, /src="data:image\/webp;base64,AAAA"/); assert.doesNotMatch(cData.innerHTML, /href="data:/);
  await cData.click('keep'); await cData.click('apply');
  assert.deepEqual([dataSaved[0].imageUrl, dataSaved[0].imageSourceUrl], [dataUrl, '']);
});

test('review feedback gating, add-flow selection, auto-select, pagination, keyboard nav, visibility exposure, and warnings', async t => {
  const feedback = [], c1 = new ReviewContainer(); let fail = true;
  mountImageReview(c1, [word('first'), word('second')], { findImages: async () => [img('new')], onFeedback: (...a) => feedback.push(a), onApply: () => { if (fail) throw new Error('Save failed'); } });
  await c1.click('next', 0); await c1.click('keep', 0); await c1.click('skip', 1); assert.equal(feedback.length, 0);
  await c1.click('apply'); assert.equal(feedback.length, 0);
  fail = false; await c1.click('apply');
  assert.deepEqual([feedback.length, feedback[0][0].id, feedback[0][1], feedback[0][2].url], [1, 'first', 'good', img('new').url]);
  const cCancel = new ReviewContainer();
  mountImageReview(cCancel, [word('cancelled')], { onFeedback: (...a) => feedback.push(a) });
  await cCancel.click('keep'); await cCancel.click('cancel'); assert.equal(feedback.length, 1);

  const cStale = new ReviewContainer(), taughtStale = [];
  mountImageReview(cStale, [word('stale'), word('saved')], { onApply: () => ({ appliedIds: ['saved'] }), onFeedback: i => { taughtStale.push(i.id); throw new Error('Learning unavailable'); } });
  await cStale.click('keep-all'); await cStale.click('apply'); await Promise.resolve();
  assert.deepEqual(taughtStale, ['saved']); assert.doesNotMatch(cStale.innerHTML, /could not be applied/);

  const cAdd = new ReviewContainer(), opts = Array.from({ length: 6 }, (_, i) => img(`option-${i}`)), taughtAdd = []; let addSaved;
  mountImageReview(cAdd, [{ ...word('new', false), imageCandidates: opts }], { allowSkipPending: true, onApply: r => { addSaved = r; }, findImages: () => assert.fail('Must not search'), onFeedback: (_w, action, sel) => taughtAdd.push({ action, url: sel.url }) });
  assert.equal((cAdd.innerHTML.match(/data-image-review-action="choose"/g) || []).length, 6);
  await cAdd.click('choose', 0, 4); await cAdd.click('apply');
  assert.deepEqual([addSaved[0].imageUrl, Object.hasOwn(addSaved[0], 'imageCandidates'), taughtAdd], [opts[4].url, false, [{ action: 'good', url: opts[4].url }]]);

  const cSkipAll = new ReviewContainer(), orig2 = [word('one', false), word('two', false)]; let skipAllSaved;
  mountImageReview(cSkipAll, orig2.map((w, i) => ({ ...w, imageUrl: img(`proposal${i}`).url, imageCandidates: [img(`proposal${i}`)] })), { allowSkipPending: true, originalWords: orig2, onApply: r => { skipAllSaved = r; }, onFeedback: () => assert.fail('Unselected not labels') });
  await cSkipAll.click('apply'); assert.deepEqual(skipAllSaved.map(w => w.imageUrl), ['', '']);

  const best = { ...img('automatic'), ml: { model: CLIP_TAG, sense: 'exact', trainedLabels: 40, selected: 0.4, margin: 0.12, unwanted: 0.05, preference: 0.96, score: 0.5 } };
  const runnerUp = { ...img('runnerup'), ml: { ...best.ml, score: 0.4 } };
  assert.equal(canAutoSelectImage([best, runnerUp]), true);
  for (const patch of [{ margin: -0.1 }, { unwanted: 0.3 }, { selected: 0.1 }, { score: 0.42 }]) assert.equal(canAutoSelectImage([{ ...best, ml: { ...best.ml, ...patch } }, runnerUp]), false);
  assert.equal(canAutoSelectImage([{ ...best, ml: { ...best.ml, trainedLabels: 0, preference: 0.5 } }, runnerUp]), true);
  assert.equal(canAutoSelectImage([best]), false);
  assert.equal(canAutoSelectImage([best, runnerUp, { ...runnerUp, ml: { ...runnerUp.ml, score: 0.49 } }]), false);
  assert.equal(canAutoSelectImage([{ ...best, ml: { ...best.ml, contrast: null, margin: 0 } }, runnerUp]), true);
  const cAuto = new ReviewContainer(); let autoSaved;
  mountImageReview(cAuto, [{ ...word('automatic', false), imageCandidates: [best, runnerUp] }], { onApply: r => { autoSaved = r; }, onFeedback: () => assert.fail('Auto choices not labels') });
  await cAuto.click('apply'); assert.equal(autoSaved[0].imageUrl, best.url);

  const cDefer = new ReviewContainer(); let deferCtx;
  mountImageReview(cDefer, [word('deferred', false)], { findImages: async () => [img('chosen')], onApply: (_r, ctx) => { deferCtx = ctx; }, onFeedback: () => {} });
  await cDefer.click('next'); await cDefer.click('keep'); await cDefer.click('apply');
  assert.deepEqual(deferCtx.feedback.map(l => [l.action, l.image.url]), [['good', img('chosen').url]]);

  const cSingle = new ReviewContainer(), origSingle = word('single', false); let singleSaved;
  mountImageReview(cSingle, [{ ...origSingle, imageCandidates: [img('one'), img('two')] }], { allowSkipPending: true, originalWords: [origSingle], onApply: r => { singleSaved = r; }, onFeedback: () => assert.fail('No label on skip') });
  assert.doesNotMatch(cSingle.innerHTML, />Skip<|Keep all proposed/);
  await cSingle.click('choose', 0, 1); await cSingle.click('skip');
  assert.deepEqual([singleSaved[0].word, singleSaved[0].definition, singleSaved[0].imageUrl], [origSingle.word, origSingle.definition, '']);

  const cMany = new ReviewContainer();
  mountImageReview(cMany, [{ ...word('many', false), imageCandidates: Array.from({ length: 12 }, (_, i) => img(`option-${i}`)) }], { findImages: () => assert.fail('Local batch') });
  assert.equal((cMany.innerHTML.match(/data-image-review-action="choose"/g) || []).length, 9);
  await cMany.click('next');
  assert.equal((cMany.innerHTML.match(/data-image-review-action="choose"/g) || []).length, 12);
  assert.doesNotMatch(cMany.innerHTML, /image-review__preview|max-height:62vh/);

  const cWait = new ReviewContainer(); let finishWait, waitSig, waitSaved;
  mountImageReview(cWait, [word('waiting', false)], { allowSkipPending: true, findImages: (_w, o) => { waitSig = o.signal; return new Promise(r => { finishWait = r; }); }, onApply: r => { waitSaved = r; }, onFeedback: () => assert.fail('No feedback') });
  const pWait = cWait.click('next'); await cWait.click('skip');
  assert.deepEqual([waitSaved[0].imageUrl, waitSig.aborted], ['', true]);
  finishWait([img('late')]); await pWait; assert.equal(waitSaved[0].imageUrl, '');

  const cKey = new ReviewContainer(); let keySaved, prevented = false;
  mountImageReview(cKey, [{ ...word('keyboard', false), imageCandidates: [img('a'), img('b'), img('c')] }], { onApply: r => { keySaved = r; }, findImages: () => assert.fail('Local'), onFeedback: () => {} });
  cKey.keyHandler({ key: 'ArrowRight', preventDefault: () => { prevented = true; }, target: { closest: () => ({ dataset: { imageReviewIndex: '0', imageReviewCandidate: '0' } }) } });
  assert.deepEqual([prevented, (cKey.innerHTML.match(/aria-checked="true"/g) || []).length], [true, 1]);
  await cKey.click('apply'); assert.equal(keySaved[0].imageUrl, img('b').url);

  const cEnd = new ReviewContainer();
  mountImageReview(cEnd, [{ ...word('keyboard-pages', false), imageCandidates: Array.from({ length: 12 }, (_, i) => img(`key-${i}`)) }], { findImages: () => assert.fail('Local') });
  assert.doesNotMatch(cEnd.innerHTML, /key-11-thumb/);
  cEnd.keyHandler({ key: 'End', preventDefault() {}, target: { closest: () => ({ dataset: { imageReviewIndex: '0', imageReviewCandidate: '0' } }) } });
  assert.match(cEnd.innerHTML, /aria-checked="true"[^>]*data-image-review-candidate="11"/); assert.match(cEnd.innerHTML, /key-11-thumb/);

  withGlobals(t, { innerWidth: 800, innerHeight: 600 });
  const cExp = new ReviewContainer(), photos = Array.from({ length: 6 }, (_, i) => img(`exposure-${i}`)), expTaught = []; let expSaved;
  cExp.querySelectorAll = () => [{ index: 0 }, { index: 1 }, { index: 2, loaded: false }, { index: 3, top: 700 }, { index: 4, top: 570 }].map(({ index, top = 50, loaded = true }) => ({
    complete: loaded, naturalWidth: loaded ? 400 : 0, getBoundingClientRect: () => ({ top, bottom: top + 100, left: 50, right: 250, width: 200, height: 100 }),
    closest: () => ({ dataset: { imageReviewCandidate: String(index) } }),
  }));
  mountImageReview(cExp, [{ ...word('exposure', false), imageCandidates: photos }], { onApply: r => { expSaved = r; }, onFeedback: (...a) => expTaught.push(a) });
  await cExp.click('choose', 0, 0); assert.equal(expTaught.length, 0);
  await cExp.click('apply');
  assert.deepEqual(expTaught.map(a => [a[1], a[2].url]), [['good', photos[0].url], ['less-preferred', photos[1].url]]);
  assert.deepEqual([expTaught[1][3].preferredImage.url, expSaved[0].imageFeedback.rejectedUrls], [photos[0].url, []]);

  const cUi = new ReviewContainer();
  mountImageReview(cUi, [{ ...word('simple', false), imageCandidates: [img('one'), img('two')] }]);
  assert.doesNotMatch(cUi.innerHTML, /training|model|labels|parameters|Learning your taste|Compare two|fit meaning|rated examples|confidence|certainty/i);
  assert.match(cUi.innerHTML, /Choose an image/); assert.match(cUi.innerHTML, /Find more/);

  const cPages = new ReviewContainer(), pageReqs = []; let pageCalls = 0;
  mountImageReview(cPages, [{ ...word('pages', false), imageCandidates: Array.from({ length: 9 }, (_, i) => img(`first-${i}`)) }], {
    findImages: async (_w, o) => { pageReqs.push(o); pageCalls++; return Array.from({ length: 9 }, (_, i) => img(`page-${pageCalls}-${i}`)); },
  });
  const countChoices = () => (cPages.innerHTML.match(/data-image-review-action="choose"/g) || []).length;
  assert.deepEqual([countChoices(), pageCalls], [9, 0]);
  await cPages.click('next');
  assert.deepEqual([countChoices(), pageCalls, pageReqs[0].limit, pageReqs[0].page], [18, 1, 9, 2]);
  assert.ok(pageReqs[0].excludeUrls.includes(img('first-8').url)); assert.match(cPages.innerHTML, /page-1-8-thumb/);

  const cWarn = new ReviewContainer();
  mountImageReview(cWarn, [{ ...word('warning', false), imageCandidates: [{ ...img('uncertain'), ml: { uncertain: true } }, { ...img('below'), ml: { belowThreshold: true } }, { ...img('confident'), ml: { uncertain: false, belowThreshold: false } }, img('unscored')] }]);
  assert.equal((cWarn.innerHTML.match(/class="image-match-warning"/g) || []).length, 2);
  assert.match(cWarn.innerHTML, /Choose image 1 for word warning — uncertain match/);
  assert.match(cWarn.innerHTML, /Choose image 2 for word warning — uncertain match/);
  assert.match(cWarn.innerHTML, /Choose image 3 for word warning"/);
  assert.match(cWarn.innerHTML, /role="img" aria-label="Uncertain match — check that this image fits the meaning\."/);
  assert.match(cWarn.innerHTML, /image-review__choice-label"><span class="image-match-warning"/);
  assert.match(cWarn.innerHTML, /fa-triangle-exclamation/);

  const cUnchecked = new ReviewContainer();
  mountImageReview(cUnchecked, [{ ...word('not-checked', false), imageCandidates: [{ ...img('not-checked'), ml: { screening: 'not-scored', uncertain: true, belowThreshold: false } }] }]);
  assert.match(cUnchecked.innerHTML, /Image matching could not finish\. These suggestions have not been checked\./);
  assert.match(cUnchecked.innerHTML, /Choose image 1 for word not-checked — not checked/);
  assert.match(cUnchecked.innerHTML, /Not checked — image matching could not finish/);
  assert.doesNotMatch(cUnchecked.innerHTML, /No images passed the match threshold/);
});

test('library image helpers group words, detect reuse, cycle concepts, filter exclusions, and replay review patches', () => {
  assert.deepEqual([...reusedImageUrls([{ id: '1', imageUrl: 'https://images.example/shared.jpg' }, { id: '2', imageUrl: 'https://images.example/shared.jpg' }, { id: '3', imageUrl: 'https://images.example/unique.jpg' }, { id: '4', imageUrl: '' }])], ['https://images.example/shared.jpg']);
  const groups = groupWordCards([{ id: 'bank-finance', word: 'Bank', definition: 'A financial institution.' }, { id: 'bank-river', word: 'bank', definition: 'Land beside a river.' }, { id: 'steady', word: 'steady', definition: 'Firmly fixed.' }]);
  assert.equal(groups.length, 2); assert.deepEqual(groups[0].meanings.map(m => m.id), ['bank-finance', 'bank-river']);

  const q = 'worker pulling two joined metal pieces apart';
  assert.deepEqual(activeImageSearchQueries(q), [q]); assert.deepEqual(activeImageSearchQueries(q), activeImageSearchQueries(q));
  const scenes = ['first visible scene', 'second visible scene', 'third visible scene'];
  const s2 = nextImageSuggestionState(scenes, scenes[0], 1), s3 = nextImageSuggestionState(scenes, s2.concept, s2.page), np = nextImageSuggestionState(scenes, s3.concept, s3.page);
  assert.deepEqual([s2, s3, np, nextImageSuggestionState([], 'custom scene', 2)], [
    { concept: scenes[1], page: 1, index: 1 }, { concept: scenes[2], page: 1, index: 2 }, { concept: scenes[0], page: 2, index: 0 }, { concept: 'custom scene', page: 3, index: -1 },
  ]);

  assert.deepEqual(imageUrlsUsedByOtherWords([{ id: 'current', imageUrl: 'https://images.example/current.jpg', imageSourceUrl: 'https://source.example/current' }, { id: 'other', imageUrl: 'https://images.example/other.jpg', imageSourceUrl: 'https://source.example/other' }], 'current'), ['https://images.example/other.jpg', 'https://source.example/other']);
  const cur = { url: 'https://images.example/current.jpg', sourceUrl: 'https://source.example/current', isCurrent: true };
  assert.deepEqual(activeImageResultCandidates(cur, [{ url: cur.url, sourceUrl: cur.sourceUrl }, { url: 'https://images.example/new.jpg', sourceUrl: 'https://source.example/new' }]), [{ url: 'https://images.example/new.jpg', sourceUrl: 'https://source.example/new' }]);

  const rej = { url: 'https://photos.test/standing-small.jpg', sourceUrl: 'https://photos.test/standing', searchQuery: 'running fox' };
  const running = { url: 'https://photos.test/running.jpg', sourceUrl: 'https://photos.test/running', searchQuery: rej.searchQuery };
  assert.deepEqual(remainingImageCandidates([rej, { ...rej, url: 'https://photos.test/standing-large.jpg' }, running], rej), [running]);

  const latest = { id: 'fox', word: 'run', definition: 'Move quickly on foot.', imageFeedback: { rejectedUrls: ['https://photos.test/synced-wrong.jpg'], preferredConcepts: ['running fox'], goodUrls: [] } };
  const reviewed = { ...latest, imageUrl: 'https://photos.test/chosen.jpg', imageFeedback: { rejectedUrls: [] } };
  const wrong = { url: 'https://photos.test/standing.jpg' };
  const patch = reviewedImagePatch(latest, reviewed, [{ word: latest, action: 'wrong', image: wrong }, { word: latest, action: 'less-preferred', image: { url: 'https://photos.test/also-valid.jpg' } }, { word: { id: 'other' }, action: 'wrong', image: { url: 'https://photos.test/other-meaning.jpg' } }]);
  assert.deepEqual([patch.imageFeedback.rejectedUrls, patch.imageFeedback.preferredConcepts, patch.imageUrl, Object.hasOwn(reviewedImagePatch(latest, reviewed), 'imageFeedback')],
    [[wrong.url, 'https://photos.test/synced-wrong.jpg'], ['running fox'], reviewed.imageUrl, false]);
});

test('library editor handles wrong-meaning rejection, refill, saved-photo removal, sync races, multi-scene prompts, and merged senses', async t => {
  const e1 = installLibraryEditor(t, 'running fox rejection gallery');
  e1.container.click('[data-edit-word]'); await finishLibrarySearch(e1.container);
  e1.container.click('#refresh-library-images'); await finishLibrarySearch(e1.container);
  assert.match(e1.container.innerHTML, /Searching: “running fox rejection gallery” · page 2/);
  e1.container.click('[data-library-image]');
  const selUrl = e1.container.innerHTML.match(/class="selected-image-preview"><img src="([^"]+)"/)[1], before1 = e1.requests.length;
  e1.container.click('#image-wrong');
  assert.equal(e1.requests.length, before1);
  assert.match(e1.container.innerHTML, /Searching: “running fox rejection gallery” · page 2/);
  assert.equal(e1.container.querySelectorAll('[data-library-image]').length, 1);
  assert.doesNotMatch(e1.container.innerHTML, new RegExp(selUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual([e1.word.imageFeedback.rejectedUrls, e1.word.imageFeedback.preferredConcepts], [[selUrl, selUrl.replace('/0.jpg', '/source/0')], []]);

  const e2 = installLibraryEditor(t, 'running fox rejection refill', 1);
  e2.container.click('[data-edit-word]'); await finishLibrarySearch(e2.container);
  e2.container.click('#refresh-library-images'); await finishLibrarySearch(e2.container);
  e2.container.click('[data-library-image]'); e2.container.click('#image-wrong'); await finishLibrarySearch(e2.container);
  assert.match(e2.container.innerHTML, /Searching: “running fox rejection refill” · page 2/);
  assert.equal(e2.container.querySelectorAll('[data-library-image]').length, 0);
  assert.match(e2.container.innerHTML, /No images matched this custom interpretation/);

  const prompt3 = 'running fox rejection saved photo', e3 = installLibraryEditor(t, prompt3);
  e3.word.imageUrl = `https://library-feedback.test/${encodeURIComponent(prompt3)}/0.jpg`;
  e3.word.imageSourceUrl = `https://library-feedback.test/${encodeURIComponent(prompt3)}/source/0`;
  const savedUrl = e3.word.imageUrl;
  e3.container.click('[data-edit-word]'); await finishLibrarySearch(e3.container);
  assert.equal(e3.container.querySelectorAll('[data-library-image]').length, 1);
  const before3 = e3.requests.length; e3.container.click('#image-wrong');
  assert.deepEqual([e3.requests.length, e3.word.imageUrl, e3.word.imageFeedback.rejectedUrls.includes(savedUrl), e3.container.querySelectorAll('[data-library-image]').length], [before3, '', true, 1]);
  assert.match(e3.container.innerHTML, /Searching: “running fox rejection saved photo” · page 1/);
  assert.match(e3.container.innerHTML, /Running fox leaping through meadow/);

  const e4 = installLibraryEditor(t, 'running fox changed sense');
  e4.container.click('[data-edit-word]'); await finishLibrarySearch(e4.container);
  e4.container.click('[data-library-image]'); e4.word.definition = 'Manage and operate a business.';
  const before4 = e4.patches.length; e4.container.click('#image-wrong');
  assert.deepEqual([e4.patches.length, e4.word.imageFeedback], [before4, undefined]);
  assert.match(e4.container.querySelector('#library-edit-message').textContent, /Save the intended meaning before hiding/);

  let finishPending; const pendingRes = new Promise(r => { finishPending = r; });
  const e5 = installLibraryEditor(t, 'running fox pending sync meaning', 2, () => pendingRes);
  e5.container.click('[data-edit-word]');
  for (let i = 0; i < 20 && !e5.requests.some(r => r.host === 'api.openverse.org'); i++) await new Promise(setImmediate);
  assert.ok(e5.requests.some(r => r.host === 'api.openverse.org')); assert.match(e5.container.innerHTML, /image-suggestion-loading/);
  e5.word.definition = 'Manage and operate a business.'; finishPending(); await finishLibrarySearch(e5.container);
  assert.deepEqual([e5.container.querySelectorAll('[data-library-image]').length, e5.word.imageFeedback], [0, undefined]);
  assert.doesNotMatch(e5.container.innerHTML, /Running fox leaping through meadow|Fox standing beside running stream/);
  assert.match(e5.container.innerHTML, /meaning changed/i);

  const e6 = installLibraryEditor(t, 'running fox pending scene meaning');
  e6.container.click('[data-edit-word]'); e6.word.definition = 'Manage and operate a business.';
  await finishLibrarySearch(e6.container);
  assert.deepEqual([e6.requests, e6.container.querySelectorAll('[data-library-image]').length], [[], 0]);
  assert.match(e6.container.innerHTML, /meaning changed/i);

  const e7 = installLibraryEditor(t, 'fox running pagination trial', 30);
  await e7.container.click('[data-edit-word]'); await finishLibrarySearch(e7.container);
  const count7 = () => (e7.container.innerHTML.match(/data-library-image="/g) || []).length;
  assert.equal(count7(), 3); const before7 = e7.requests.length;
  await e7.container.click('#refresh-library-images'); await finishLibrarySearch(e7.container);
  assert.ok(e7.requests.length > before7); assert.equal(count7(), 6);

  const e8 = installLibraryEditor(t, '');
  globalThis.localStorage.setItem('keepvocab_gemini_live_key_v1', 'synthetic-library-scene-key');
  globalThis.localStorage.setItem('keepvocab_image_candidate_budget', '9');
  Object.assign(e8.word, { word: 'conquest', definition: 'A victory gained through force.', partOfSpeech: 'noun' });
  e8.word.imageScenes = { version: 1, generatorVersion: '5', source: 'gemini', fingerprint: imageSenseFingerprint(e8.word), generatedAt: new Date().toISOString(), scenes: ['soldier planting a flag on a captured ridge', 'troops entering a fortified city after battle', 'army raising a banner over a captured fortress'] };
  const queries = [];
  withGlobals(t, {
    fetch: async val => {
      const u = new URL(val), q = u.searchParams.get('q');
      if (u.hostname !== 'api.openverse.org') return { ok: true, json: async () => ({}) };
      queries.push(q);
      return { ok: true, json: async () => ({ results: Array.from({ length: 15 }, (_, i) => ({ title: `${q} frame ${i}`, thumbnail: `https://all-scenes.test/${encodeURIComponent(q)}/${i}.jpg`, foreign_landing_url: `https://all-scenes.test/source/${encodeURIComponent(q)}/${i}` })) }) };
    },
  });
  await e8.container.click('[data-edit-word]'); await finishLibrarySearch(e8.container);
  assert.equal(new Set(queries).size, 3); assert.match(e8.container.innerHTML, /Results from all search prompts/);
  assert.equal((e8.container.innerHTML.match(/data-library-image="/g) || []).length, 9);
  await e8.container.click('[data-image-concept]', 1); await finishLibrarySearch(e8.container);
  assert.equal((e8.container.innerHTML.match(/data-library-image="/g) || []).length, 3);
  await e8.container.click('[data-image-concept]', 0); await finishLibrarySearch(e8.container);
  assert.match(e8.container.innerHTML, /Results from all search prompts/);
  assert.equal((e8.container.innerHTML.match(/data-library-image="/g) || []).length, 9);

  const e9 = installLibraryEditor(t, 'a runner');
  e9.word.groupedSenses = [{ id: 'a', partOfSpeech: 'verb', definition: 'Move quickly on foot.' }, { id: 'b', partOfSpeech: 'verb', definition: 'Move at a fast pace on foot.' }];
  renderLibraryView(e9.container);
  assert.deepEqual([e9.container.innerHTML.includes('data-edit-word="running"'), e9.container.innerHTML.includes('data-unmerge-meaning'), e9.container.innerHTML.includes('Unmerge')], [true, false, false]);
});

test('Visual Match starts with saved data images without searching for replacements', async t => {
  let words = ['jump', 'run'].map((w, i) => ({
    id: `inline-${i}`, word: w, definition: i ? 'Move quickly on foot.' : 'Push off the ground into the air.', monthYear: 'November 2026',
    imageUrl: `data:image/webp;base64,${i ? 'AQID' : 'AAAA'}`, imageSourceUrl: '', imageAttribution: 'Uploaded image',
    createdAt: '2026-11-01T00:00:00.000Z', nextReviewDate: '2026-11-01T00:00:00.000Z',
  }));
  let settings = {}, searches = 0;
  patchDriveSync(t, { getActiveNotebook: () => 'November 2026 Vocabulary', getWordsByMonthYear: () => words, getWords: () => words, getSettings: () => settings, updateSettings: p => { settings = { ...settings, ...p }; }, saveWords: v => { words = v; } });
  withGlobals(t, { window: { location: { hash: '#visual' } }, fetch: async () => { searches++; throw new Error('Image search must not run for saved cues.'); } });
  const container = { innerHTML: '', querySelector: () => ({ addEventListener() {} }), querySelectorAll: () => [] };
  await renderVisualMatchMode(container);
  assert.match(container.innerHTML, /Which word best matches this image/);
  assert.match(container.innerHTML, /src="data:image\/webp;base64,/);
  assert.doesNotMatch(container.innerHTML, /Preparing visual cues|href="data:/);
  assert.equal(searches, 0);
});
