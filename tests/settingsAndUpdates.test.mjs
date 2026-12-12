import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_DOWNLOAD_MB } from '../js/ml/clipConfig.js';
import { renderSettingsView, requestImageModelDownload } from '../js/components/SettingsView.js';
import { MemoryStorage } from '../js/services/driveSync.js?v=18908';
import { initializeImageLearning, disableImageLearning, getImageModelCapability } from '../js/services/imageLearning.js?v=18908';
import { getFsrsLearningStatus } from '../js/services/fsrsLearning.js';
import { withGlobals } from './helpers/testEnv.mjs';

function makeContainer() {
  const controls = new Map();
  const query = sel => controls.get(sel) || controls.set(sel, {
    value: '', checked: false, hidden: false, disabled: false, listeners: new Map(),
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    classList: { toggle() {} }, querySelector: child => query(`${sel} ${child}`), removeAttribute(name) { delete this[name]; }
  }).get(sel);
  return { container: { innerHTML: '', querySelector: query, querySelectorAll: () => [] }, query, controls };
}

async function setup(t) {
  withGlobals(t, { localStorage: new MemoryStorage(), Worker: globalThis.Worker });
  localStorage.setItem('keepvocab_image_learning_device_v1', JSON.stringify({ enabled: false, prompted: true }));
  await initializeImageLearning({ cacheStorage: { keys: async () => [] } });
  const ctx = makeContainer();
  t.after(() => { ctx.container.releaseImageLearning?.(); ctx.container.releaseMeaningModel?.(); ctx.container.releaseFsrsLearning?.(); disableImageLearning(); });
  return ctx;
}

function installDownloadDialog(t) {
  const dialogs = [];
  withGlobals(t, { document: {
    activeElement: { isConnected: true, focus() {} }, body: { appendChild(d) { dialogs.push(d); } },
    createElement() {
      const controls = new Map();
      return {
        innerHTML: '', listeners: new Map(),
        querySelector: sel => controls.get(sel) || controls.set(sel, { listeners: new Map(), focus() {}, addEventListener(type, cb) { this.listeners.set(type, cb); } }).get(sel),
        addEventListener(type, cb) { this.listeners.set(type, cb); },
        remove() { dialogs.splice(dialogs.indexOf(this), 1); }
      };
    }
  } });
  return dialogs;
}

test('Settings keeps user-facing preferences, saves FSRS config, and sanitizes image worker states', async t => {
  const { container, query, controls } = await setup(t);
  let worker;
  globalThis.Worker = class { constructor() { worker = this; } postMessage(req) { this.request = req; } terminate() {} };
  renderSettingsView(container);
  const copy = container.innerHTML.replace(/<[^>]*>/g, ' ');
  for (const re of [/Image suggestions/, /corrections stay on this device/, /Reset photo preferences/, /Recall target/, /Adjust timing from my practice/]) assert.match(copy, re);
  assert.ok(copy.includes(`About ${MODEL_DOWNLOAD_MB} MB`));
  assert.doesNotMatch(copy, /FSRS|parameters|weights|revision|labels|logistic|encoder|held-out|negative example|Fit from review history/i);
  for (const sel of ['#image-training-rows', '#image-learning-diagnostics', '#image-training-inspector', '#train-memory-model', '#memory-training-diagnostics']) assert.equal(controls.has(sel), false);

  const enable = query('#enable-image-learning'), status = query('#image-learning-status');
  assert.deepEqual([status.textContent, query('#disable-image-learning').hidden, query('#clear-image-model').hidden], ['Off.', true, true]);
  query('#memory-retention').value = '0.95'; query('#memory-auto-training').checked = false;
  query('#memory-settings-form').listeners.get('submit')({ preventDefault() {} });
  assert.deepEqual([getFsrsLearningStatus().config.retention, getFsrsLearningStatus().config.automaticTraining], [0.95, false]);
  assert.match(query('#memory-settings-status').textContent, /Review preferences saved/);

  const action = enable.listeners.get('click')();
  assert.equal(status.textContent, 'Downloading…');
  worker.onmessage({ data: { type: 'status', phase: 'loading', progress: 135, message: 'WASM tensor backend initializing', backend: 'wasm' } });
  assert.equal(status.textContent, 'Downloading… 100%');
  worker.onmessage({ data: { type: 'status', phase: 'ready', message: 'Trained revision 20; 516 parameters changed' } });
  worker.onmessage({ data: { id: worker.request.id, result: { backend: 'wasm' } } });
  await action;
  assert.deepEqual([status.textContent, enable.hidden, query('#clear-image-model').hidden], ['Ready.', true, false]);
  worker.onmessage({ data: { type: 'status', phase: 'scoring', message: 'Scored 12 image embeddings' } });
  assert.equal(status.textContent, 'Ready.');
  worker.onmessage({ data: { type: 'status', phase: 'error', message: 'ONNX unsupported kernel; private debug details' } });
  assert.match(status.textContent, /Try turning them on again/);
  assert.doesNotMatch(status.textContent, /ONNX|kernel|private|embedding|parameters|revision/i);
  assert.equal(enable.hidden, false);
  await query('#disable-image-learning').listeners.get('click')();
  assert.equal(status.textContent, 'Off.');
  await query('#reset-image-preferences').listeners.get('click')();
  assert.equal(status.textContent, 'Photo preferences reset.');
});

test('failed model enabling and mobile capability checks behave safely', async t => {
  const { container, query } = await setup(t);
  globalThis.Worker = class { postMessage(req) { queueMicrotask(() => this.onmessage({ data: { id: req.id, error: 'ONNX model decoder stack detail' } })); } terminate() {} };
  renderSettingsView(container);
  const enable = query('#enable-image-learning');
  await enable.listeners.get('click')();
  assert.deepEqual([query('#image-learning-status').textContent, enable.disabled], ['Could not turn on image suggestions. Check your connection and try again.', false]);

  const phone = { userAgent: 'Android', hardwareConcurrency: 8 };
  assert.deepEqual([
    getImageModelCapability({ navigator: { ...phone, deviceMemory: 2 } }).status,
    getImageModelCapability({ navigator: phone }).status,
    getImageModelCapability({ navigator: { ...phone, deviceMemory: 8 } }).warning,
    getImageModelCapability({ navigator: { ...phone, deviceMemory: 8, hardwareConcurrency: 2 } }).status,
    getImageModelCapability({ navigator: { hardwareConcurrency: 2, deviceMemory: 2 } }).warning
  ], ['limited', 'unknown', '', 'limited', '']);
});

test('slow phone can decline before downloads start, then explicitly download anyway', async t => {
  const { container, query } = await setup(t);
  t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'Android', deviceMemory: 2, hardwareConcurrency: 4 }));
  const dialogs = installDownloadDialog(t);
  let workers = 0;
  globalThis.Worker = class {
    constructor() { workers += 1; assert.equal(dialogs.length, 0); }
    postMessage(data) { assert.equal(data.allowDownloads, true); queueMicrotask(() => this.onmessage({ data: { id: data.id, result: { backend: 'wasm' } } })); }
    terminate() {}
  };
  renderSettingsView(container);
  const enable = query('#enable-image-learning'), skipped = enable.listeners.get('click')();
  assert.deepEqual([workers, dialogs.length], [0, 1]);
  assert.match(dialogs[0].innerHTML, /Performance warning|adding a word can take longer/);
  assert.match(dialogs[0].innerHTML, /aria-describedby="image-model-description image-model-performance-warning"/);
  dialogs[0].querySelector('[data-decline]').listeners.get('click')();
  await skipped;
  assert.deepEqual([workers, enable.disabled, JSON.parse(localStorage.getItem('keepvocab_image_learning_device_v1')).enabled], [0, false, false]);
  const accepted = enable.listeners.get('click')();
  assert.match(dialogs[0].innerHTML, /Download anyway/);
  dialogs[0].querySelector('[data-download]').listeners.get('click')();
  await accepted;
  assert.deepEqual([workers, query('#image-learning-status').textContent], [1, 'Ready.']);
});

test('unknown phone capability is included in initial consent prompt and update status UI tracks all states', async t => {
  t.mock.getter(globalThis, 'navigator', () => ({ userAgent: 'iPhone', hardwareConcurrency: 6 }));
  const dialogs = installDownloadDialog(t);
  let installations = 0;
  const started = initializeImageLearning({ storage: new MemoryStorage(), cacheStorage: { keys: async () => [] }, requestDownload: requestImageModelDownload, enable: async () => { installations += 1; } });
  for (let turn = 0; turn < 10 && !dialogs.length; turn += 1) await new Promise(setImmediate);
  assert.deepEqual([dialogs.length, installations], [1, 0]);
  assert.match(dialogs[0].innerHTML, /could not verify this phone/);
  dialogs[0].listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  await started;
  assert.equal(installations, 0);

  let result;
  withGlobals(t, { keepVocabDesktop: { checkForUpdates: async () => { if (result instanceof Error) throw result; return result; } } });
  const { container, query } = makeContainer();
  renderSettingsView(container);
  assert.match(container.innerHTML, /https:\/\/github.com\/RODIONOLIINYK\/KeepVocab\/releases\/latest/);
  const check = query('[data-check-update]'), install = query('[data-install-update]'), downloads = query('[data-update-downloads]'), status = query('[data-update-status]');

  result = { status: 'unavailable', currentVersion: '1.8.2', latestVersion: '1.8.7', message: 'Version 1.8.7 needs a compatible installer.' };
  await check.onclick();
  assert.deepEqual([status.textContent, install.hidden, downloads.hidden], [result.message, true, false]);

  result = { status: 'available', currentVersion: '1.8.6', update: { version: '1.8.7' } };
  await check.onclick();
  assert.deepEqual([install.hidden, downloads.hidden], [false, true]);
  assert.match(status.textContent, /1.8.7 is ready/);

  result = { status: 'current', currentVersion: '1.8.7' };
  await check.onclick();
  assert.equal(install.hidden, true);
  assert.match(status.textContent, /up to date \(1.8.7\)/);

  result = new Error('Update server unavailable');
  await check.onclick();
  assert.deepEqual([status.textContent, install.hidden, downloads.hidden, check.disabled], [result.message, true, true, false]);
});
