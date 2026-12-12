import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorage, driveSync } from '../js/services/driveSync.js?v=18908';
import { consolidationStatusMessages, setupAddWordModal } from '../js/components/AddWordModal.js';
import { mountMeaningPairReview } from '../js/components/MeaningPairReview.js';
import { renderMeaningExplanation, reviewedExplanationPatch, applyReviewedExplanations, renderExplanationReview } from '../js/components/MeaningExplanation.js';
import { renderLibraryView } from '../js/components/LibraryView.js';
import { getMeaningCorrectionsForTraining, createMeaningJudgment, recordMeaningJudgment } from '../js/services/localSenseGrouping.js';
import { disableImageLearning } from '../js/services/imageLearning.js?v=18908';
import { MEANING_MODEL_TAG } from '../js/ml/meaningConfig.js';
import { removeMeaningModel } from '../js/services/meaningReference.js';
import { withGlobals, jsonResponse, geminiResponse } from './helpers/testEnv.mjs';

const VOID_TAGS = new Set(['input', 'br', 'hr', 'img']);
class MockElement {
  constructor(tag) {
    const set = new Set(), sync = () => { this._className = [...set].join(' '); };
    Object.assign(this, {
      tagName: tag.toUpperCase(), children: [], parentNode: null, attributes: new Map(), listeners: new Map(), style: {}, dataset: {},
      _className: '', _textContent: '', value: '', hidden: false, disabled: false, type: '', lang: '', rows: 0,
      classList: {
        _sync: v => { set.clear(); for (const n of String(v || '').split(/\s+/).filter(Boolean)) set.add(n); },
        add: (...ns) => { ns.forEach(n => set.add(n)); sync(); },
        remove: (...ns) => { ns.forEach(n => set.delete(n)); sync(); },
        toggle: (n, f) => { const on = f === undefined ? !set.has(n) : Boolean(f); on ? set.add(n) : set.delete(n); sync(); return on; },
        contains: n => set.has(n)
      }
    });
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList._sync(this._className); }
  get id() { return this.attributes.get('id') || ''; } set id(v) { this.attributes.set('id', String(v)); }
  get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._textContent; }
  set textContent(v) { this.children = []; this._textContent = v == null ? '' : String(v); }
  get innerHTML() { return this._rawInnerHTML || ''; } set innerHTML(v) { this.children = []; this._textContent = ''; this._rawInnerHTML = String(v || ''); }
  setAttribute(k, v) {
    const val = String(v); this.attributes.set(k, val);
    if (k === 'class') this.className = val; else if (k === 'hidden') this.hidden = true; else if (k === 'disabled') this.disabled = true;
    else if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
  }
  getAttribute(k) { return k === 'class' ? this.className : k === 'hidden' ? (this.hidden ? '' : null) : k === 'disabled' ? (this.disabled ? '' : null) : (this.attributes.get(k) ?? null); }
  append(...ns) { for (const n of ns) if (typeof n === 'string') this._textContent += n; else if (n) { n.parentNode = this; this.children.push(n); } }
  appendChild(n) { this.append(n); return n; }
  replaceChildren(...ns) { this.children = []; this._textContent = ''; this.append(...ns); }
  addEventListener(t, fn) { (this.listeners.get(t) || this.listeners.set(t, []).get(t)).push(fn); }
  async dispatchEvent(ev) { const e = { target: this, preventDefault() {}, stopImmediatePropagation() {}, ...ev }; for (const fn of this.listeners.get(e.type) || []) await fn(e); }
  async click() { if (!this.disabled) await this.dispatchEvent({ type: 'click' }); }
  focus() {}
  insertAdjacentHTML(_pos, html) { for (const n of parseHtml(html)) this.appendChild(n); }
  _matches(s) {
    if (s[0] === '#') return this.id === s.slice(1);
    if (s[0] === '.') return this.classList.contains(s.slice(1));
    if (s[0] === '[' && s.at(-1) === ']') {
      const a = s.slice(1, -1), eq = a.match(/^([^=]+)="([^"]*)"$/);
      return eq ? this.getAttribute(eq[1]) === eq[2] : this.attributes.has(a) || (a === 'data-meaning-mode' && Object.hasOwn(this.dataset, 'meaningMode'));
    }
    return this.tagName === s.toUpperCase();
  }
  querySelectorAll(s) { const out = []; const walk = n => { for (const c of n.children) { if (c._matches(s)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
}
function parseHtml(html) {
  const root = new MockElement('div'), stack = [root], re = /<\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  for (let m; (m = re.exec(html.replace(/<!--[\s\S]*?-->/g, ''))); ) {
    const [full, tag, attrs, text] = m;
    if (text !== undefined) { if (text.trim()) stack.at(-1).append(text); continue; }
    if (full.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
    const el = new MockElement(tag);
    for (const am of attrs.matchAll(/([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g)) el.setAttribute(am[1], am[2] ?? '');
    stack.at(-1).appendChild(el);
    if (!VOID_TAGS.has(tag.toLowerCase()) && !full.endsWith('/>')) stack.push(el);
  }
  return root.children;
}
function setupDom(t) {
  const storage = new MemoryStorage(), body = new MockElement('body'), prevStorage = driveSync.storage;
  const document = { body, createElement: tag => new MockElement(tag), getElementById: id => body.querySelector(`#${id}`), querySelectorAll: s => body.querySelectorAll(s), addEventListener() {} };
  withGlobals(t, { document, window: { addEventListener() {}, setTimeout: fn => { fn(); return 1; } }, localStorage: storage, fetch: globalThis.fetch, caches: globalThis.caches, Worker: globalThis.Worker });
  driveSync.storage = storage; disableImageLearning();
  t.after(() => { disableImageLearning(); driveSync.storage = prevStorage; });
  return { storage, document, $: id => document.getElementById(id) };
}
function installMergeModel(t) {
  globalThis.caches = { open: async () => ({ has: async () => true }), delete: async () => true };
  globalThis.Worker = class { postMessage({ id, pairs = [] }) { queueMicrotask(() => this.onmessage({ data: { id, result: { model: MEANING_MODEL_TAG, scores: pairs.map(() => 0) } } })); } terminate() {} };
  t.after(removeMeaningModel);
}
const dictPayload = (word, partOfSpeech, defs, phonetics) => [{ word, ...(phonetics ? { phonetics } : {}), meanings: [{ partOfSpeech, definitions: defs.map(definition => ({ definition })) }] }];
const waitFor = async (pred, tries = 40, ms = 5) => { for (let i = 0; i < tries && !pred(); i++) await new Promise(r => setTimeout(r, ms)); };
const btnByText = (el, text) => el.querySelectorAll('button').find(b => b.textContent === text);
const submitWord = async ($, word) => { $('add-word-input').value = word; await $('add-word-lookup-form').dispatchEvent({ type: 'submit' }); };
const stubDriveSync = (t, patch) => { const saved = Object.entries(patch).map(([k]) => [k, driveSync[k]]); Object.assign(driveSync, patch); t.after(() => { for (const [k, fn] of saved) driveSync[k] = fn; }); };

test('consolidation status retains actionable warnings without technical diagnostics or counts', () => {
  const single = consolidationStatusMessages({ senses: [{ id: 'g1' }, { id: 'g2' }], consolidationWarning: 'Meaning groups contradicted a saved Different meanings judgment.', meaningInference: { local: 'ready', comparedPairs: 2, scorer: 'calibrated-equivalence', gemini: 'failed' }, senseConsolidation: { originalCount: 4, coreCount: 2 } }, { single: true });
  assert.equal(single.warning, 'Automatic meaning grouping warning: Meaning groups contradicted a saved Different meanings judgment.');
  assert.deepEqual(single.lines, [single.warning]); assert.equal(single.diagnostics, ''); assert.equal(single.summary, '');
  const bulk = consolidationStatusMessages({ senses: [{ id: 'g1' }, { id: 'g2' }], consolidationWarning: 'Meaning grouping is temporarily unavailable.', meaningInference: { local: 'unavailable', comparedPairs: 0 }, senseConsolidation: { originalCount: 3, coreCount: 2 } }, { single: false });
  assert.equal(bulk.warning, 'Meaning grouping is temporarily unavailable.'); assert.deepEqual(bulk.lines, [bulk.warning]);
  const quiet = consolidationStatusMessages({ senses: [{ id: 'g1' }], meaningInference: { local: 'not-needed', comparedPairs: 0 }, senseConsolidation: { originalCount: 1, coreCount: 1 } }, { single: true });
  assert.equal(quiet.warning, ''); assert.equal(quiet.diagnostics, '');
});
test('AddWordModal shows actionable warnings only in single and bulk flows', async t => {
  const { storage, $ } = setupDom(t);
  storage.setItem('keepvocab_gemini_live_key_v1', 'synthetic-gemini-test-key');
  globalThis.fetch = async url => {
    const s = String(url);
    if (s.includes('freedictionaryapi.com')) return jsonResponse(dictPayload('charge', 'verb', ['To demand money as a price for a service.', 'To accuse someone formally of an offence.'], [{ text: '/tʃɑːdʒ/' }]));
    if (s.includes('generativelanguage.googleapis.com')) return jsonResponse({ error: { message: 'Synthetic Gemini outage' } }, 500);
    throw new Error(`Unexpected fetch URL: ${s}`);
  };
  setupAddWordModal(); await submitWord($, 'charge'); await waitFor(() => !$('btn-auto-fetch-word').disabled);
  const notes = $('add-word-consolidation-notes'), children = notes.children;
  assert.equal(notes.hidden, false); assert.equal(children.length, 1);
  assert.ok(children[0].classList.contains('consolidation-warning')); assert.equal(children[0].getAttribute('role'), 'alert');
  assert.match(children[0].textContent, /Synthetic Gemini outage/);
  assert.equal(children.some(c => c.classList.contains('consolidation-diagnostics') || c.classList.contains('consolidation-summary')), false);
  $('bulk-word-input').value = 'charge'; await $('prepare-bulk-words').click();
  const bulkRow = $('bulk-word-results').querySelector('.bulk-word-row'); assert.ok(bulkRow);
  const bulkNotes = bulkRow.children.filter(el => el.classList.contains('sense-helper'));
  assert.equal(bulkNotes.length, 1); assert.ok(bulkNotes[0].classList.contains('consolidation-warning'));
});
test('MeaningPairReview logs exact decisions without vectors, workers or permanent overrides', async t => {
  const { document } = setupDom(t);
  const a = { id: 'a', word: 'probe', partOfSpeech: 'verb', definition: 'To examine closely with an instrument.' };
  const b = { id: 'b', word: 'probe', partOfSpeech: 'verb', definition: '(UK) To investigate thoroughly.' };
  let changes = 0; globalThis.Worker = class { constructor() { assert.fail('Feedback must not load an encoder'); } };
  const container = document.createElement('div');
  mountMeaningPairReview(container, { word: 'probe', senses: [a, b] }, { onChange: r => { changes++; assert.equal(r.label, 1); }, encodeDefinitionTexts: () => assert.fail('Feedback must not encode vectors') });
  await container.children[0].click(); await btnByText(container.children[1], 'Same meaning').click();
  assert.equal(changes, 1); assert.equal(container.children[1].hidden, false);
  const saved = (await getMeaningCorrectionsForTraining()).corrections.find(r => r.word === 'probe');
  assert.equal(saved.label, 1); assert.equal(saved.senseA.definition, a.definition);
  const persisted = await driveSync.imageHistory.readState('meaningEquivalenceLearning-v1');
  assert.deepEqual(Object.keys(persisted), ['corrections']); assert.equal(JSON.stringify(persisted).includes('rawA'), false);
  const next = document.createElement('div'); mountMeaningPairReview(next, { word: 'probe', senses: [a, b] });
  await next.children[0].click(); assert.ok(btnByText(next.children[1], 'Same meaning'));
});
test('MeaningPairReview stays closed when the user closes it during an asynchronous update', async t => {
  const { document } = setupDom(t);
  let release, started; const updating = new Promise(r => { started = r; });
  const container = document.createElement('div');
  mountMeaningPairReview(container, { word: 'bank', senses: [{ partOfSpeech: 'noun', definition: 'A financial institution.' }, { partOfSpeech: 'noun', definition: 'The land alongside a river.' }] }, { onChange: async () => { started(); await new Promise(r => { release = r; }); } });
  const [opener, panel] = container.children; await opener.click();
  const pending = btnByText(panel, 'Different meanings').click();
  await updating; await opener.click(); release(); await pending;
  assert.equal(panel.hidden, true); assert.equal(opener.getAttribute('aria-expanded'), 'false');
});
test('MeaningPairReview skips deterministic near-duplicates and already-judged near-duplicate twins', async t => {
  const { document } = setupDom(t); await driveSync.imageHistory.ready;
  const calm = ['To make calm.', 'To become calm.', '(transitive) To make calm.', '(intransitive) To become calm.', 'To soothe or quiet down.'].map((definition, i) => ({ id: 'abcde'[i], word: 'calm', partOfSpeech: 'verb', definition }));
  const container = document.createElement('div');
  mountMeaningPairReview(container, { word: 'calm', senses: calm }, { sessionRecords: [createMeaningJudgment('calm', calm[0], calm[1], false)] });
  await container.children[0].click();
  const texts = container.children[1].querySelectorAll('p').map(p => p.textContent);
  assert.ok(texts.some(x => x === 'To soothe or quiet down.'), 'review queue should skip all calm make/become near-duplicate twins and advance to unjudged pairs');
  assert.ok(!texts.some(x => x === '(intransitive) To become calm.') || !texts.some(x => x === '(transitive) To make calm.'));
});
test('AddWordModal shows an Unmerge button on merged meanings and splits them cleanly when clicked', async t => {
  const { $ } = setupDom(t); installMergeModel(t); await driveSync.imageHistory.ready;
  globalThis.fetch = async url => {
    if (String(url).includes('freedictionaryapi.com')) return jsonResponse(dictPayload('warm', 'verb', ['(transitive) To make or keep warm.', '(intransitive) To make or keep warm.', 'To show affection toward.'], [{ text: '/wɔːm/' }]));
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  setupAddWordModal(); await submitWord($, 'warm'); await waitFor(() => !$('btn-auto-fetch-word').disabled);
  const list = $('add-word-sense-list'), unmergeBtn = list.querySelector('.sense-unmerge-btn');
  assert.equal(list.querySelectorAll('.sense-option').length, 2);
  assert.ok(unmergeBtn, 'merged sense row must render an Unmerge button'); assert.equal(unmergeBtn.textContent, 'Unmerge');
  const before = (await getMeaningCorrectionsForTraining()).corrections.length;
  await unmergeBtn.click();
  const review = list.querySelector('.unmerge-review');
  assert.ok(review.textContent.includes('(transitive) To make or keep warm.')); assert.ok(review.textContent.includes('(intransitive) To make or keep warm.'));
  assert.equal(list.querySelectorAll('.sense-option').length, 2, 'preview must not split yet');
  await btnByText(review, 'Keep merged').click();
  assert.equal((await getMeaningCorrectionsForTraining()).corrections.length, before, 'cancel must not record a label');
  await unmergeBtn.click(); await btnByText(list.querySelector('.unmerge-review'), 'Unmerge these meanings').click();
  await waitFor(() => list.querySelectorAll('.sense-option').length >= 3);
  assert.equal(list.querySelectorAll('.sense-option').length, 3); assert.equal(list.querySelector('.sense-unmerge-btn'), null);
  assert.ok((await getMeaningCorrectionsForTraining()).corrections.some(r => r.word === 'warm' && r.action === 'unmerge' && r.surface === 'add-word'));
  await $('add-word-lookup-form').dispatchEvent({ type: 'submit' }); await waitFor(() => list.querySelectorAll('.sense-option').length === 2);
  assert.equal(list.querySelectorAll('.sense-option').length, 2, 'new lookup must merge normally despite the log');
});
test('user correction journal preserves merge/unmerge reversals and exact provenance without storing vectors or overrides', async t => {
  setupDom(t);
  const a = { word: 'correction-probe', partOfSpeech: 'noun', sourceDefinition: 'Original dictionary A.', sourceUrl: 'https://dictionary.test/a', license: 'CC BY-SA' };
  const b = { ...a, sourceDefinition: 'Original dictionary B.', sourceUrl: 'https://dictionary.test/b' };
  for (const label of [false, true, false]) await recordMeaningJudgment(a.word, a, b, label, { encodeDefinitionTexts: async () => null, surface: 'library', modelScore: .72 });
  const state = await getMeaningCorrectionsForTraining(), events = state.corrections.filter(r => r.word === a.word);
  assert.deepEqual(events.map(r => r.label), [0, 1, 0]); assert.equal(new Set(events.map(r => r.id)).size, 3);
  assert.equal(events[0].senseA.sourceDefinition, a.sourceDefinition); assert.equal(events[0].senseB.sourceUrl, b.sourceUrl);
  assert.equal(events[0].model.score, .72); assert.equal(events[0].trainingEligibility, 'pending-dictionary-provenance-validation'); assert.equal(state.records, undefined);
});
test('AddWordModal keeps Review similar meanings open and applies decisions only to the current lookup', async t => {
  const { $ } = setupDom(t); installMergeModel(t);
  globalThis.fetch = async () => jsonResponse(dictPayload('bank', 'noun', ['A financial institution.', 'A business providing financial services.', 'The land alongside a river.']));
  setupAddWordModal(); await submitWord($, 'bank');
  const container = $('add-word-meaning-review'), list = $('add-word-sense-list');
  await waitFor(() => container.children.length > 0);
  const [opener, panel] = container.children;
  assert.equal(list.querySelectorAll('.sense-option').length, 3);
  await opener.click(); await btnByText(panel, 'Same meaning').click();
  assert.equal(list.querySelectorAll('.sense-option').length, 2); assert.equal(container.children[1], panel, 'regrouping must keep the same review panel');
  assert.equal(panel.hidden, false); assert.equal(opener.getAttribute('aria-expanded'), 'true');
  await btnByText(panel, 'Different meanings').click(); assert.equal(panel.hidden, false);
  await btnByText(panel, 'Skip').click(); assert.match(panel.textContent, /No more meaning pairs/);
  await $('add-word-lookup-form').dispatchEvent({ type: 'submit' }); await waitFor(() => list.querySelectorAll('.sense-option').length === 3);
  assert.equal(list.querySelectorAll('.sense-option').length, 3); assert.notEqual(container.children[1], panel); assert.equal(container.children[1].hidden, true);
});
test('jit shows every source in a three-member merge, including the displayed representative', async t => {
  const { $ } = setupDom(t); installMergeModel(t);
  const defs = ['(US, originally prison slang, derogatory) An inexperienced, foolhardy young man.', '(African-American Vernacular, Florida, slang) A term of address for a young man.', '(African-American Vernacular, slang) A child.'];
  globalThis.fetch = async () => jsonResponse(dictPayload('jit', 'noun', defs));
  setupAddWordModal(); await submitWord($, 'jit');
  const review = $('add-word-meaning-review'); await waitFor(() => review.children.length > 0);
  await review.children[0].click();
  for (let i = 0; i < 2; i++) await btnByText(review.children[1], 'Same meaning').click();
  const list = $('add-word-sense-list'), sources = list.querySelector('.merged-definition-list'), items = sources.querySelectorAll('[role="listitem"]');
  assert.equal(list.querySelectorAll('.sense-option').length, 1); assert.ok(sources.textContent.includes('All 3 merged definitions')); assert.equal(items.length, 3);
  for (const d of defs) assert.ok(items.some(item => item.textContent.endsWith(d)));
});
test('bulk import shows all merged definitions and uses a compact example disclosure', async t => {
  const { $ } = setupDom(t); installMergeModel(t);
  globalThis.fetch = async () => jsonResponse(dictPayload('warm', 'verb', ['To make or keep warm.', '(transitive) To make or keep warm.', '(intransitive) To make or keep warm.']));
  setupAddWordModal(); $('bulk-word-input').value = 'warm'; await $('prepare-bulk-words').click();
  const row = $('bulk-word-results').querySelector('.bulk-word-row'), sources = row.querySelector('.merged-definition-list'), disclosure = row.querySelector('.bulk-example-details');
  assert.ok(sources.textContent.includes('All 3 merged definitions')); assert.equal(sources.querySelectorAll('[role="listitem"]').length, 3);
  assert.equal(disclosure.tagName, 'DETAILS'); assert.match(disclosure.querySelector('summary').textContent, /example \(optional\)/i);
});
test('progressive lookup keeps the final grouping order, preserves explicit choices, and starts fresh after close', async t => {
  const { storage, $ } = setupDom(t);
  storage.setItem('keepvocab_gemini_live_key_v1', 'synthetic-progressive-grouping-key');
  const defs = ['To make a quiet repeated sound.', 'To emit a faint noise over and over.', 'To move rapidly around a room.'];
  let lookups = 0, finishMerge;
  globalThis.fetch = async (url, req) => {
    if (String(url).includes('freedictionaryapi.com')) { lookups++; return jsonResponse(dictPayload('buzz', 'verb', defs)); }
    const [{ id, senses }] = JSON.parse(JSON.parse(req.body).contents[0].parts[0].text.split('\nParts: ')[1]);
    const distinct = senses.find(s => s.definition.includes('move rapidly'));
    const groups = [{ members: [distinct.id], definition: distinct.definition, usageNote: '' }, { members: senses.filter(s => s !== distinct).map(s => s.id), definition: defs[0], usageNote: '' }];
    return new Promise(resolve => { finishMerge = () => resolve(geminiResponse({ parts: { [id]: groups } })); });
  };
  const modal = setupAddWordModal(), list = $('add-word-sense-list');
  for (const selectRaw of [false, true]) {
    finishMerge = null; modal.open(); await submitWord($, 'buzz');
    await waitFor(() => Boolean(finishMerge), 100, 2); assert.ok(finishMerge);
    const raw = list.querySelectorAll('.sense-option'); assert.equal(raw.length, 3);
    if (selectRaw) await raw[1].click();
    finishMerge(); await waitFor(() => !$('btn-auto-fetch-word').disabled, 100, 2); assert.ok(!$('btn-auto-fetch-word').disabled);
    const final = list.querySelectorAll('.sense-option');
    assert.equal(final.length, 2); assert.match(final[0].textContent, /move rapidly/); assert.match(final[1].textContent, /2 merged/);
    assert.equal(final[0].getAttribute('aria-pressed'), String(!selectRaw)); assert.equal(final[1].getAttribute('aria-pressed'), String(selectRaw));
    modal.close(); assert.equal($('add-word-input').value, ''); assert.equal(list.querySelectorAll('.sense-option').length, 0);
  }
  assert.equal(lookups, 2, 'closing drops the lookup and merge result caches');
  assert.equal(storage.getItem('keepvocab_dictionary_cache_v5'), null); assert.equal(storage.getItem('keepvocab_learner_meaning_groups_v1'), null);
});
test('single and bulk lookup show dictionary choices without grouping controls when both providers are absent', async t => {
  const { $ } = setupDom(t); globalThis.Worker = undefined;
  globalThis.fetch = async url => { assert.match(String(url), /freedictionaryapi/); return jsonResponse(dictPayload('bank', 'noun', ['A financial institution.', 'The land alongside a river.'])); };
  setupAddWordModal(); await submitWord($, 'bank');
  for (let i = 0; i < 40 && $('btn-auto-fetch-word').disabled; i++) await new Promise(setImmediate);
  assert.equal($('add-word-meaning-modes').hidden, true); assert.equal($('add-word-meaning-review').children.length, 0);
  assert.equal($('add-word-sense-list').querySelectorAll('.sense-option').length, 2); assert.equal($('btn-save-new-word').disabled, false);
  $('bulk-word-input').value = 'bank'; await $('prepare-bulk-words').click();
  const row = $('bulk-word-results').querySelector('.bulk-word-row');
  assert.equal(row.querySelector('.meaning-mode-switch'), null); assert.equal(row.querySelector('select').children.length, 2);
});

const explainSource = 'Appearing to be foreign; strange, unfamiliar.';
const explainOriginal = { id: 'meaning', word: 'outlandish', partOfSpeech: 'adjective', definition: explainSource, sourceDefinition: explainSource, example: '' };
const explainCandidate = { ...explainOriginal, definition: 'Very strange or unusual, especially compared with what people normally expect.', example: 'His outlandish outfit made everyone turn to look.', usageNote: 'Use it for ideas, clothes, or behaviour that seem unusually strange.', explanationSource: 'gemini', explanationVersion: 2 };

test('a learner explanation has one primary meaning and optional source evidence, with escaped text', () => {
  const html = renderMeaningExplanation({ ...explainCandidate, usageNote: '<script>bad</script>' });
  assert.match(html, /class="meaning-definition"/); assert.ok(html.includes(explainCandidate.definition));
  assert.match(html, /<summary>Dictionary source<\/summary>/); assert.ok(html.includes(explainSource));
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/); assert.doesNotMatch(html, /concise|Full definition|<script>/);
  assert.doesNotMatch(renderMeaningExplanation(explainOriginal), /<details/);
});
test('review application requires a modern example bound to the exact saved source sense', () => {
  const patch = reviewedExplanationPatch(explainOriginal, explainCandidate);
  assert.equal(patch.definition, explainCandidate.definition); assert.equal(patch.sourceDefinition, explainSource); assert.equal(patch.example, explainCandidate.example);
  assert.equal(patch.exampleSourceUrl, ''); assert.equal(patch.exampleLicense, ''); assert.ok(!Object.hasOwn(patch, 'practiceStats'));
  assert.throws(() => reviewedExplanationPatch(explainOriginal, { ...explainCandidate, sourceDefinition: 'Another sense.' }), /does not match/);
  assert.throws(() => reviewedExplanationPatch(explainOriginal, { ...explainCandidate, example: '' }), /modern example/);
  assert.throws(() => reviewedExplanationPatch(explainOriginal, { ...explainCandidate, example: 'I think I have ſeen your Ladyſhip in ſuch an outlandiſh one.' }), /modern example/);
});
test('review preserves progress changed while preview is open and skips separately edited meanings', () => {
  const latest = { ...explainOriginal, practiceStats: { attempts: 12 }, srs: { stability: 20 } }, patches = [];
  const service = { getWords: () => [latest], updateWord: (id, patch) => { patches.push({ id, patch }); Object.assign(latest, patch); } };
  assert.deepEqual(applyReviewedExplanations(service, [{ original: explainOriginal, candidate: explainCandidate, selected: true }]), { applied: 1, skipped: 0 });
  assert.equal(latest.practiceStats.attempts, 12); assert.equal(latest.srs.stability, 20); assert.equal(patches.length, 1);
  assert.deepEqual(applyReviewedExplanations(service, [{ original: explainOriginal, candidate: explainCandidate, selected: true }]), { applied: 0, skipped: 1 });
});
test('Library shows the canonical learner explanation and no competing short clue', t => {
  const controls = new Map(), container = { innerHTML: '', querySelector: s => controls.get(s) || controls.set(s, { addEventListener() {}, value: '' }).get(s), querySelectorAll: () => [] };
  const list = () => [{ ...explainCandidate, conciseDefinition: 'Obsolete competing clue.' }];
  stubDriveSync(t, { getActiveNotebook: () => 'October 2026 Vocabulary', getWords: list, getWordsByMonthYear: list, getMonthlyArchives: () => [{ monthYear: 'October 2026', wordCount: 1, count: 1 }] });
  renderLibraryView(container);
  assert.ok(container.innerHTML.includes(explainCandidate.definition)); assert.ok(container.innerHTML.includes(explainCandidate.example));
  assert.match(container.innerHTML, /Understand meaning/);
  assert.doesNotMatch(container.innerHTML, /Obsolete competing clue|shorten-definition|conciseDefinition|Choose the notebook you want to manage|Keep your vocabulary, meanings, and memory cues in one place/);
});
test('an empty or failed explanation has no review form or Apply button', () => {
  assert.equal(renderExplanationReview([]), ''); assert.equal(renderExplanationReview([{ original: explainOriginal, error: 'provider failed' }]), '');
});
test('Library exposes Delete beside Edit and confirms before deleting a meaning', t => {
  const controls = new Map(), getControl = s => controls.get(s) || controls.set(s, { callbacks: {}, dataset: {}, value: '', addEventListener(e, fn) { this.callbacks[e] = fn; } }).get(s);
  const deleteButton = getControl('delete-button'); deleteButton.dataset.deleteWord = explainCandidate.id;
  const container = { innerHTML: '', querySelector: getControl, querySelectorAll: s => s === '[data-delete-word]' ? [deleteButton] : [] };
  let words = [{ ...explainCandidate }]; const deleted = [];
  stubDriveSync(t, { getActiveNotebook: () => 'October 2026 Vocabulary', getWords: () => words, getWordsByMonthYear: () => words, getMonthlyArchives: () => [], deleteWord: id => { deleted.push(id); words = []; } });
  renderLibraryView(container);
  const actions = container.innerHTML.split('class="library-card-actions"')[1].split('<details')[0];
  assert.match(actions, /data-edit-word="meaning"/); assert.match(actions, /data-delete-word="meaning"/); assert.match(actions, /> Delete<\/button>/);
  deleteButton.callbacks.click(); assert.deepEqual(deleted, []); assert.match(container.innerHTML, /Delete this meaning of/);
  getControl('[data-confirm-delete]').callbacks.click({ currentTarget: { dataset: { confirmDelete: explainCandidate.id } } });
  assert.deepEqual(deleted, [explainCandidate.id]); assert.match(container.innerHTML, /Add your first word/);
});
