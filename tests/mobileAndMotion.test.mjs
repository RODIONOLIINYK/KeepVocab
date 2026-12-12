import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveMobileViewportState, setupMobileViewport } from '../js/utils/mobileViewport.js';
import { focusPracticeInput } from '../js/components/PracticeElements.js';
import { renderSpellingMode } from '../js/components/PracticeModes.js';
import { mountUseItExercise } from '../js/components/UseItExercise.js';
import { DriveSyncService, MemoryStorage, driveSync } from '../js/services/driveSync.js?v=18908';
import { animateDisclosures } from '../js/utils/disclosureMotion.js';

const dims = ov => ({ layoutWidth: 390, layoutHeight: 844, viewportHeight: 844, baselineHeight: 844, editableFocused: true, ...ov });

function createEnv({ coarsePointer = false, visualViewport = true } = {}) {
  const values = new Map(), names = new Set();
  const style = { getPropertyValue: n => values.get(n) || '', setProperty: (n, v) => values.set(n, v), removeProperty: n => values.delete(n) };
  const classList = { contains: n => names.has(n), toggle(n, f) { f ? names.add(n) : names.delete(n); } };
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  const win = Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, visualViewport: visualViewport ? viewport : undefined, matchMedia: () => ({ matches: coarsePointer }) });
  const doc = Object.assign(new EventTarget(), { documentElement: { clientWidth: 390, clientHeight: 844, style }, body: { classList }, activeElement: { tagName: 'BODY' } });
  return {
    window: win, document: doc, viewport, style, classList,
    focus(el) { doc.activeElement = el; doc.dispatchEvent(new Event('focusin')); },
    async blur() { doc.activeElement = { tagName: 'BODY' }; doc.dispatchEvent(new Event('focusout')); await Promise.resolve(); },
    resize({ width = doc.documentElement.clientWidth, height = win.innerHeight, visualHeight = viewport.height, top = viewport.offsetTop } = {}) {
      doc.documentElement.clientWidth = win.innerWidth = width; doc.documentElement.clientHeight = win.innerHeight = height;
      viewport.height = visualHeight; viewport.offsetTop = top;
      win.dispatchEvent(new Event('resize')); viewport.dispatchEvent(new Event('resize'));
    }
  };
}

class PracticeContainer {
  controls = new Map(); focusCalls = []; markup = '';
  set innerHTML(v) { this.markup = v; this.controls.clear(); }
  get innerHTML() { return this.markup; }
  querySelector(sel) {
    const ok = sel.startsWith('#') ? this.markup.includes(`id="${sel.slice(1)}"`) : sel.startsWith('[') && this.markup.includes(sel.slice(1, -1));
    if (!ok) return null;
    if (!this.controls.has(sel)) {
      const c = this;
      this.controls.set(sel, { value: '', listeners: {}, addEventListener(e, cb) { this.listeners[e] = cb; }, focus(options) { c.focusCalls.push({ selector: sel, options }); } });
    }
    return this.controls.get(sel);
  }
  querySelectorAll() { return []; }
}

function withPractice(touch, fn) {
  const persistence = new DriveSyncService(new MemoryStorage()), now = new Date();
  const words = ['apple', 'pear'].map(w => ({ id: w, word: w, definition: `The meaning of ${w}.`, courseId: 'english', monthYear: 'October 2026', createdAt: new Date(now - 86400000).toISOString(), nextReviewDate: new Date(now - 60000).toISOString() }));
  persistence.saveWords(words); persistence.refreshNotebooks(); persistence.setActiveNotebook('October 2026 Vocabulary');
  const names = ['getActiveNotebook', 'getWordsByMonthYear', 'getSettings', 'updateSettings', 'getWords', 'saveWords', 'recordReview', 'appendReviewEvent'];
  const origSync = new Map(names.map(n => [n, driveSync[n]]));
  for (const n of names) driveSync[n] = n === 'appendReviewEvent' ? undefined : persistence[n].bind(persistence);
  const origMM = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia'), origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const events = [];
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches: touch }) });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { dispatchEvent(e) { events.push(e.type); } } });
  try { return fn({ persistence, words, events }); } finally {
    for (const [n, v] of origSync) driveSync[n] = v;
    if (origMM) Object.defineProperty(globalThis, 'matchMedia', origMM); else delete globalThis.matchMedia;
    if (origWin) Object.defineProperty(globalThis, 'window', origWin); else delete globalThis.window;
  }
}

function withMatchMedia(matches, fn) {
  const orig = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches }) });
  try { return fn(); } finally { if (orig) Object.defineProperty(globalThis, 'matchMedia', orig); else delete globalThis.matchMedia; }
}

test('mobile viewport state derivation, Android/rotation/focus tracking, cleanup, and visualViewport fallback', async () => {
  const land = dims({ layoutWidth: 844, layoutHeight: 390, baselineHeight: 390, viewportHeight: 230 });
  const android = deriveMobileViewportState(dims({ layoutHeight: 500, viewportHeight: 500, viewportTop: 34 }));
  const trans = deriveMobileViewportState(dims({ viewportHeight: 0, viewportTop: Infinity }));
  assert.deepEqual([
    deriveMobileViewportState(dims({ viewportHeight: 725 })).keyboardOpen, deriveMobileViewportState(dims({ viewportHeight: 724 })).keyboardOpen,
    deriveMobileViewportState(dims({ viewportHeight: 500, editableFocused: false })).keyboardOpen, deriveMobileViewportState(dims({ viewportHeight: 760 })).keyboardOpen,
    android.keyboardOpen, android.visualHeight, android.visualTop,
    deriveMobileViewportState(dims({ layoutWidth: 1280, viewportHeight: 500 })).keyboardOpen, deriveMobileViewportState(dims({ viewportHeight: 400, viewportScale: 2 })).keyboardOpen,
    deriveMobileViewportState(land).keyboardOpen, deriveMobileViewportState({ ...land, coarsePointer: true }).keyboardOpen,
    trans.visualHeight, trans.visualTop, trans.keyboardOpen
  ], [false, true, false, false, true, 500, 34, false, false, false, true, 844, 0, false]);

  // Visual resize, scroll, blur
  const e1 = createEnv(), c1 = setupMobileViewport(e1);
  assert.deepEqual([e1.style.getPropertyValue('--visual-viewport-height'), e1.classList.contains('keyboard-open')], ['844px', false]);
  e1.focus({ tagName: 'INPUT', type: 'text' }); assert.equal(e1.classList.contains('keyboard-open'), false);
  e1.viewport.height = 500; e1.viewport.offsetTop = 20; e1.viewport.dispatchEvent(new Event('resize'));
  assert.deepEqual([e1.classList.contains('keyboard-open'), e1.style.getPropertyValue('--visual-viewport-height'), e1.style.getPropertyValue('--visual-viewport-top')], [true, '500px', '20px']);
  e1.viewport.offsetTop = 55; e1.viewport.dispatchEvent(new Event('scroll'));
  assert.equal(e1.style.getPropertyValue('--visual-viewport-top'), '55px');
  await e1.blur(); e1.resize({ visualHeight: 844, top: 0 });
  assert.deepEqual([e1.classList.contains('keyboard-open'), e1.style.getPropertyValue('--visual-viewport-height')], [false, '844px']);
  c1();

  // Android resize & switching fields
  const e2 = createEnv(), c2 = setupMobileViewport(e2);
  e2.focus({ tagName: 'INPUT', type: 'search' }); e2.resize({ height: 500, visualHeight: 500 });
  assert.equal(e2.classList.contains('keyboard-open'), true);
  e2.document.dispatchEvent(new Event('focusout')); e2.focus({ tagName: 'TEXTAREA' }); await Promise.resolve();
  assert.equal(e2.classList.contains('keyboard-open'), true);
  e2.resize({ height: 844, visualHeight: 844 }); assert.equal(e2.classList.contains('keyboard-open'), false); c2();

  // Rotation resets baseline; rotating with keyboard open preserves height reference; compact rotation keeps nav visible
  const e3 = createEnv({ coarsePointer: true }), c3 = setupMobileViewport(e3);
  e3.focus({ tagName: 'INPUT', type: 'text' }); e3.resize({ width: 844, height: 390, visualHeight: 390 }); e3.window.dispatchEvent(new Event('orientationchange'));
  assert.equal(e3.classList.contains('keyboard-open'), false);
  e3.resize({ height: 230, visualHeight: 230 }); assert.equal(e3.classList.contains('keyboard-open'), true); c3();

  const e4 = createEnv({ coarsePointer: true }), c4 = setupMobileViewport(e4);
  e4.focus({ tagName: 'INPUT', type: 'text' }); e4.resize({ height: 500, visualHeight: 500 }); assert.equal(e4.classList.contains('keyboard-open'), true);
  e4.resize({ width: 844, height: 230, visualHeight: 230 }); e4.window.dispatchEvent(new Event('orientationchange')); assert.equal(e4.classList.contains('keyboard-open'), true);
  e4.window.dispatchEvent(new Event('orientationchange')); e4.resize({ width: 390, height: 500, visualHeight: 500 }); assert.equal(e4.classList.contains('keyboard-open'), true);
  e4.resize({ height: 844, visualHeight: 844 }); assert.equal(e4.classList.contains('keyboard-open'), false); c4();

  const e5 = createEnv({ coarsePointer: true }); e5.resize({ width: 360, height: 640, visualHeight: 640 }); const c5 = setupMobileViewport(e5);
  e5.focus({ tagName: 'INPUT', type: 'text' }); e5.window.dispatchEvent(new Event('orientationchange')); e5.resize({ width: 640, height: 360, visualHeight: 360 });
  assert.equal(e5.classList.contains('keyboard-open'), false);
  e5.resize({ width: 360, height: 640, visualHeight: 640 }); e5.window.dispatchEvent(new Event('orientationchange'));
  assert.equal(e5.classList.contains('keyboard-open'), false); c5();

  // Noneditable vs contenteditable
  const e6 = createEnv(), c6 = setupMobileViewport(e6); e6.resize({ visualHeight: 500 });
  for (const el of [{ tagName: 'INPUT', type: 'checkbox' }, { tagName: 'INPUT', type: 'text', readOnly: true }, { tagName: 'TEXTAREA', disabled: true }, { tagName: 'SELECT' }]) {
    e6.focus(el); assert.equal(e6.classList.contains('keyboard-open'), false);
  }
  e6.focus({ tagName: 'DIV', isContentEditable: true }); assert.equal(e6.classList.contains('keyboard-open'), true); c6();

  // Cleanup restores styles and removes listeners; no visualViewport leaves fallbacks untouched
  const e7 = createEnv(); e7.style.setProperty('--visual-viewport-height', '90dvh'); e7.style.setProperty('--visual-viewport-top', '4px');
  const c7 = setupMobileViewport(e7); e7.focus({ tagName: 'INPUT', type: 'text' }); e7.document.dispatchEvent(new Event('focusout')); c7();
  e7.resize({ height: 400, visualHeight: 400 }); e7.viewport.dispatchEvent(new Event('scroll')); e7.document.dispatchEvent(new Event('focusin')); await Promise.resolve();
  assert.deepEqual([e7.style.getPropertyValue('--visual-viewport-height'), e7.style.getPropertyValue('--visual-viewport-top'), e7.classList.contains('keyboard-open')], ['90dvh', '4px', false]);

  const e8 = createEnv({ visualViewport: false }), c8 = setupMobileViewport(e8);
  e8.focus({ tagName: 'INPUT', type: 'text' }); e8.resize({ height: 400 });
  assert.deepEqual([e8.style.getPropertyValue('--visual-viewport-height'), e8.style.getPropertyValue('--visual-viewport-top'), e8.classList.contains('keyboard-open')], ['', '', false]); c8();
});

test('desktop/touch practice focus, spelling mode submissions, and Use It edit action', () => {
  withMatchMedia(false, () => {
    const calls = []; focusPracticeInput({ focus: o => calls.push(o) });
    assert.deepEqual(calls, [{ preventScroll: true }]); assert.doesNotThrow(() => focusPracticeInput(null));
  });
  withMatchMedia(true, () => {
    const calls = [], inp = { focus: o => calls.push(o) };
    focusPracticeInput(inp); assert.deepEqual(calls, []);
    focusPracticeInput(inp, { allowTouch: true }); assert.deepEqual(calls, [{ preventScroll: false }]);
  });

  withPractice(false, ({ persistence, words, events }) => {
    const c = new PracticeContainer(); renderSpellingMode(c);
    assert.deepEqual(c.focusCalls, [{ selector: '#spell-answer', options: { preventScroll: true } }]);
    const target = words.find(w => c.innerHTML.includes(w.definition));
    c.querySelector('#spell-answer').value = target.word;
    c.querySelector('#spell-form').listeners.submit({ preventDefault() {} });
    const rev = persistence.getWords().find(w => w.id === target.id);
    assert.deepEqual([rev.practiceStats.attempts, rev.practiceStats.recalled, rev.lastExerciseResult.recallType, events], [1, 1, 'listening-recall', ['keepvocab:progress']]);
    assert.match(c.innerHTML, /Excellent recall/);
  });

  withPractice(true, ({ persistence, words, events }) => {
    const c = new PracticeContainer(); renderSpellingMode(c);
    assert.deepEqual(c.focusCalls, []);
    const first = words.find(w => c.innerHTML.includes(w.definition));
    c.querySelector('#spell-answer').value = first.word;
    c.querySelector('#spell-form').listeners.submit({ preventDefault() {} });
    assert.deepEqual(c.focusCalls, []);
    c.querySelector('#spell-next').listeners.click();
    assert.deepEqual(c.focusCalls, [{ selector: '#spell-answer', options: { preventScroll: false } }]);
    const second = words.find(w => w.id !== first.id);
    assert.ok(c.innerHTML.includes(second.definition));
    c.querySelector('#spell-answer').value = 'a different word';
    c.querySelector('#spell-form').listeners.submit({ preventDefault() {} });
    const saved = persistence.getWords(), missed = saved.find(w => w.id === second.id);
    assert.deepEqual([saved.find(w => w.id === first.id).practiceStats.recalled, missed.practiceStats.missed, missed.lastExerciseResult.correct, events], [1, 1, false, ['keepvocab:progress', 'keepvocab:progress']]);
    assert.ok(Date.parse(missed.nextReviewDate) > Date.now());
  });

  withMatchMedia(true, () => {
    const c = new PracticeContainer(), sentence = 'I can restrain my enthusiasm.';
    const ctrl = mountUseItExercise(c, { word: { id: 'restrain', word: 'restrain', definition: 'To hold back.' }, sentence, result: { correct: true, feedback: 'Good use of the meaning.' } });
    assert.deepEqual(c.focusCalls, []);
    c.querySelector('[data-useit-retry]').listeners.click();
    assert.deepEqual(c.focusCalls, [{ selector: '[data-useit-sentence]', options: { preventScroll: false } }]);
    assert.ok(c.innerHTML.includes(sentence) && c.querySelector('[data-useit-form]'));
    ctrl.destroy();
  });
});

test('disclosure motion: closing animation, Escape focus return, rapid toggle cancellation, and reduced motion', async () => {
  const runDisclosure = async (reduced, fn) => {
    const cbs = {}, attrs = {}, anims = []; let focused = false;
    const summary = { setAttribute(k, v) { attrs[k] = v; }, addEventListener(e, cb) { cbs[`summary:${e}`] = cb; }, focus() { focused = true; } };
    const body = { scrollHeight: 96, style: {}, animate(frames, options) { let res, rej; const a = { frames, options, finished: new Promise((y, n) => { res = y; rej = n; }), finish: () => res(), cancel: () => rej(new Error('cancelled')) }; anims.push(a); return a; } };
    const details = { open: false, dataset: {}, querySelector: s => s === 'summary' ? summary : body, addEventListener(e, cb) { cbs[e] = cb; } };
    const orig = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
    Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches: reduced }) });
    animateDisclosures({ querySelectorAll: () => [details] });
    const ui = { details, body, attrs, anims, get focused() { return focused; }, click() { let p = false; cbs['summary:click']({ preventDefault() { p = true; } }); assert.equal(p, true); }, escape() { cbs.keydown({ key: 'Escape', preventDefault() {} }); } };
    try { await fn(ui); } finally { if (orig) Object.defineProperty(globalThis, 'matchMedia', orig); else delete globalThis.matchMedia; }
  };

  await runDisclosure(false, async ui => {
    assert.equal(ui.attrs['aria-expanded'], 'false');
    ui.click(); assert.deepEqual([ui.details.open, ui.attrs['aria-expanded'], ui.anims[0].frames[0].height], [true, 'true', '0px']);
    ui.anims[0].finish(); await Promise.resolve();
    ui.escape(); assert.deepEqual([ui.details.open, ui.focused, ui.attrs['aria-expanded'], ui.anims[1].frames[0].height], [true, true, 'false', '96px']);
    ui.anims[1].finish(); await Promise.resolve();
    assert.deepEqual([ui.details.open, ui.body.style.overflow], [false, '']);
  });
  await runDisclosure(false, async ui => {
    ui.click(); ui.click(); ui.click();
    ui.anims[1].finish(); await Promise.resolve();
    assert.deepEqual([ui.details.open, ui.attrs['aria-expanded']], [true, 'true']);
    ui.anims[2].finish(); await Promise.resolve();
    assert.equal(ui.details.open, true);
  });
  await runDisclosure(true, ui => {
    ui.click(); assert.equal(ui.details.open, true);
    ui.click(); assert.deepEqual([ui.details.open, ui.anims.length], [false, 0]);
  });
});
