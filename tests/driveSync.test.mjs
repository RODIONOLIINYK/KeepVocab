import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  DriveSyncService, DRIVE_REMOTE_REFRESH_MS, DRIVE_SYNC_MIN_INTERVAL_MS, GOOGLE_WEB_CLIENT_ID,
  MemoryStorage, backgroundSyncDelay, getCurrentMonthNotebookTitle, mergeDriveSettings,
  shouldPullFromDrive, usesNativeGoogleAuthorization
} from '../js/services/driveSync.js';
import { getGeminiSettings, restoreGeminiBackupRecord, saveGeminiSettings } from '../js/services/geminiSettings.js';
import { getImageProviderSettings, restoreImageProviderBackupRecord, saveImageProviderSettings } from '../js/services/imageSearch.js';
import { getTranslationLanguage, getTranslationName, isUkrainianTranslationEnabled } from '../js/services/translationSettings.js';
import { recordExerciseResult } from '../js/services/exerciseResult.js';
import { recordModeWordSelections } from '../js/services/wordSelection.js';

const appSource = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const unusedFetch = async () => { throw new Error('unused'); };
const res = (payload, status = 200, etag = null) => ({ ok: status >= 200 && status < 300, status, headers: { get: k => (k.toLowerCase() === 'etag' ? etag : null) }, json: async () => structuredClone(payload) });

class MockDrive {
  constructor({ files = [], presetFolder = false, userinfoEmail = null } = {}) {
    this.folder = presetFolder ? { id: 'folder', name: 'KeepVocab Dictionary Backup' } : null;
    this.files = new Map(files.map(f => [f.metadata.id, structuredClone(f)]));
    this.calls = []; this.nextId = 1; this.omitEtags = false; this.beforePatch = null; this.userinfoEmail = userinfoEmail;
    this.fetch = this.fetch.bind(this);
  }
  async fetch(url, options = {}) {
    if (this.userinfoEmail && String(url).includes('/oauth2/v3/userinfo')) return res({ email: this.userinfoEmail });
    const parsed = new URL(url), method = options.method || 'GET';
    this.calls.push({ url: String(url), parsed, options });
    if (parsed.pathname === '/drive/v3/files' && method === 'GET') {
      const q = parsed.searchParams.get('q') || '';
      if (q.includes("value='folder'")) return res({ files: this.folder ? [this.folder] : [] });
      return res({ files: q.includes("value='data'") ? [...this.files.values()].map(f => f.metadata) : [] });
    }
    if (parsed.pathname === '/drive/v3/files' && method === 'POST') return res(this.folder = { id: `folder-${this.nextId++}`, ...JSON.parse(options.body), modifiedTime: new Date().toISOString() });
    const id = decodeURIComponent(parsed.pathname.split('/').pop());
    if (parsed.pathname.startsWith('/drive/v3/files/') && parsed.searchParams.get('alt') === 'media') {
      const f = this.files.get(id);
      return f ? res(f.payload, 200, this.omitEtags ? null : `"${f.revision || 1}"`) : res({}, 404);
    }
    if (parsed.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const b = options.headers['Content-Type'].match(/boundary=([^;]+)/)[1];
      const [metadata, payload] = [...options.body.matchAll(new RegExp(`Content-Type: application/json(?:; charset=UTF-8)?\\r\\n\\r\\n([\\s\\S]*?)(?=\\r\\n--${b})`, 'g'))].map(m => JSON.parse(m[1]));
      const fid = `file-${this.nextId++}`, stored = { metadata: { id: fid, ...metadata, modifiedTime: new Date().toISOString() }, payload };
      this.files.set(fid, stored); return res(stored.metadata);
    }
    if (parsed.pathname.startsWith('/upload/drive/v3/files/') && method === 'PATCH') {
      await this.beforePatch?.(id);
      const f = this.files.get(id);
      if (!f) return res({ error: { message: 'Missing file' } }, 404);
      if (options.headers?.['If-Match'] && options.headers['If-Match'] !== `"${f.revision || 1}"`) return res({ error: { message: 'Precondition failed' } }, 412);
      f.payload = JSON.parse(options.body); f.revision = (f.revision || 1) + 1; f.metadata.modifiedTime = new Date().toISOString();
      return res(f.metadata);
    }
    return res({ error: { message: `Unhandled mock request: ${method} ${parsed.pathname}` } }, 500);
  }
  payloadByName(name) { return [...this.files.values()].find(f => f.metadata.name === name)?.payload; }
}

const makeSvc = ({ drive = null, storage = new MemoryStorage(), auth = false, fetchFn = null } = {}) => {
  const svc = new DriveSyncService(storage, fetchFn || drive?.fetch || unusedFetch);
  if (auth) { svc.accessToken = 'test-drive-token'; svc.tokenExpiresAt = Date.now() + 60_000; }
  return svc;
};
const syncAll = async (...svcs) => { for (const s of svcs) await s.syncGoogleDrive(); };
const recall = (svc, wordId, extra = {}) => recordExerciseResult({ wordId, exerciseType: 'daily-typed-recall', correct: true, recallType: 'free-recall', producedUnaided: true, ...extra }, svc).word;
async function withGlobal(key, value, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, key), prev = globalThis[key];
  globalThis[key] = value;
  try { return await fn(); } finally { if (had) globalThis[key] = prev; else delete globalThis[key]; }
}
const withGoogle = (oauth2, fn) => withGlobal('google', { accounts: { oauth2 } }, fn);
const withAndroid = (authImpl, fn) => withGlobal('Capacitor', { getPlatform: () => 'android', Plugins: { DriveAuth: authImpl } }, fn);

function makeScheduler(service) {
  const code = appSource.slice(appSource.indexOf('let driveChangeRevision ='), appSource.indexOf('function waitForGoogleIdentity'));
  const timers = [], listeners = new Map();
  const sandbox = vm.createContext({
    driveSync: service, Date, backgroundSyncDelay, shouldPullFromDrive, DRIVE_SYNC_MIN_INTERVAL_MS,
    automaticSyncTimer: null, navigator: { onLine: true }, console: { warn() {} }, document: { getElementById: () => ({ style: {} }) },
    updateDashboardDerivedState() {}, queueSmartReminderRefresh() {}, renderConnectionState() {},
    window: { addEventListener: (n, cb) => listeners.set(n, cb), setTimeout: (cb, delay) => (timers.push({ callback: cb, delay }), timers.length), setInterval() {}, clearTimeout() {} }
  });
  vm.runInContext(`${code}\nsetupAutomaticDriveBackup();`, sandbox);
  return { timers, changed: () => listeners.get('keepvocab:data-changed')(), pull: () => vm.runInContext('pullRemoteProgress({ resumed: true })', sandbox), pending: () => vm.runInContext('hasPendingDriveChanges()', sandbox) };
}

test('fresh install, current-month filing, separate senses, stable identity, and atomic multi-sense save', () => {
  const svc = makeSvc();
  assert.deepEqual([svc.getWords(), svc.getNotebooks().length, svc.getSettings().translationLanguage], [[], 1, 'en']);
  svc.updateSettings({ activeNotebook: 'January 2020 Vocabulary' }, { silent: true });
  const w = svc.addWord({ word: 'calendarwise', partOfSpeech: 'adjective', definition: 'Filed by its real creation month.' });
  assert.deepEqual([w.notebook, w.monthYear, svc.getWordsByMonthYear(w.monthYear).some(x => x.id === w.id)], [getCurrentMonthNotebookTitle(), getCurrentMonthNotebookTitle().replace(/ Vocabulary$/, ''), true]);
  svc.saveWords([], { silent: true });
  const river = svc.addWord({ word: 'bank', partOfSpeech: 'noun', definition: 'The land beside a river.' });
  const finance = svc.addWord({ word: 'bank', partOfSpeech: 'noun', definition: 'A financial institution.' });
  const edited = svc.updateWord(finance.id, { definition: 'An institution that holds and lends money.', imageCustomConcept: 'customer depositing cash at a bank counter' });
  assert.equal(svc.getWords().length, 2); assert.notEqual(river.id, finance.id);
  assert.deepEqual([edited.id, edited.senseId, svc.getWords().find(x => x.id === finance.id).imageCustomConcept], [finance.id, finance.senseId, 'customer depositing cash at a bank counter']);
  assert.throws(() => svc.addWord({ word: 'bank', partOfSpeech: 'noun', definition: 'The land beside a river.' }), /meaning.*already/i);
  assert.throws(() => svc.updateWord(river.id, { imageUrl: 'javascript:alert(1)' }), /https:\/\//);

  const svc2 = makeSvc(); svc2.saveWords([], { silent: true });
  const saved = svc2.addWords([
    { word: 'bank', partOfSpeech: 'noun', definition: 'A financial institution.', example: 'She deposited money at the bank.' },
    { word: 'bank', partOfSpeech: 'noun', definition: 'The land beside a river.', example: 'They rested on the river bank.' }
  ]);
  assert.deepEqual([saved.length, svc2.getWords().filter(x => x.word === 'bank').length, svc2.getMonthlyArchives()[0].wordCount, svc2.getMonthlyArchives()[0].count], [2, 2, 1, 2]);
  assert.notEqual(saved[0].id, saved[1].id); assert.notEqual(saved[0].senseId, saved[1].senseId);
  assert.throws(() => svc2.addWords([{ word: 'bank', partOfSpeech: 'noun', definition: 'A place that holds money.' }, { word: 'bank', partOfSpeech: 'noun', definition: 'A place that holds money.' }]), /duplicate definition/i);
  assert.equal(svc2.getWords().length, 2);
});

test('first sync creates folder, monthly files, and settings file; reinstall restores exact state', async () => {
  const drive = new MockDrive(), orig = makeSvc({ drive, auth: true });
  orig.saveWords([], { silent: true });
  const intended = orig.addWord({ word: 'run', partOfSpeech: 'noun', definition: 'An act or spell of running, not the verb meaning.', example: 'She went for a run.', createdAt: '2026-05-03T09:00:00.000Z', box: 4, nextReviewDate: '2026-08-01T00:00:00.000Z', practiceStats: { version: 1, attempts: 7, recalled: 5, missed: 2, selections: 9, byMode: { flashcards: { attempts: 3, recalled: 2, missed: 1, selections: 4 } } } }, 'May 2026 Vocabulary');
  orig.addWord({ word: 'yield', partOfSpeech: 'verb', definition: 'To furnish or produce.', createdAt: '2026-07-20T10:00:00.000Z' }, 'July 2026 Vocabulary');
  orig.updateSettings({ dailyGoal: 31, activeNotebook: 'May 2026 Vocabulary', learningStats: { sessionsCompleted: 7, speakingMinutes: 18, weakWordsImproved: 3 }, speakingProgress: { completed: ['rent-apartment', 'present-idea'], level: 'B2' } }, { silent: true });
  const first = await orig.syncGoogleDrive(), sp = drive.payloadByName('KeepVocab Settings.json');
  assert.deepEqual([drive.folder.name, drive.folder.mimeType, drive.folder.appProperties.keepVocabBackup, first.months, first.createdFiles, [...drive.files.values()].map(i => i.metadata.name).sort()],
    ['KeepVocab Dictionary Backup', 'application/vnd.google-apps.folder', 'folder', 2, 3, ['Dictionary July 2026.json', 'Dictionary May 2026.json', 'KeepVocab Settings.json']]);
  assert.deepEqual([drive.payloadByName('Dictionary May 2026.json').schemaVersion, drive.payloadByName('Dictionary July 2026.json').monthYear, sp.schemaVersion, sp.settings.dailyGoal, sp.settings.learningStats.sessionsCompleted, sp.settings.speakingProgress.completed, sp.settings.courseProfiles.english.dailyGoal],
    [2, 'July 2026', 2, 31, 7, ['rent-apartment', 'present-idea'], 31]);
  for (const val of ['folder', 'data']) assert.ok(drive.calls.some(c => c.parsed.searchParams.get('q')?.includes(`appProperties has { key='keepVocabBackup' and value='${val}' }`)));

  const reinstalled = makeSvc({ drive, auth: true }), rSync = await reinstalled.syncGoogleDrive(), r = reinstalled.getWords().find(w => w.id === intended.id);
  assert.deepEqual([rSync.totalWords, reinstalled.getWords().some(w => w.source === 'sample'), r.word, r.partOfSpeech, r.definition, r.example, r.monthYear, r.notebook, r.box, r.nextReviewDate, r.practiceStats.recalled, r.practiceStats.byMode.flashcards.missed, reinstalled.getSettings().dailyGoal, reinstalled.getSettings().learningStats.sessionsCompleted, reinstalled.getSettings().speakingProgress.completed, reinstalled.getMonthlyArchives().map(a => a.monthYear)],
    [2, false, 'run', 'noun', 'An act or spell of running, not the verb meaning.', 'She went for a run.', 'May 2026', 'May 2026 Vocabulary', 4, '2026-08-01T00:00:00.000Z', 5, 1, 31, 7, ['rent-apartment', 'present-idea'], ['July 2026', 'May 2026']]);
});

test('multi-device merge protects recall over metadata/selections, resolves concurrent answers & sense conflicts', async () => {
  const drive = new MockDrive(), first = makeSvc({ drive, auth: true }), second = makeSvc({ drive, auth: true });
  const added = first.addWord({ word: 'remember', definition: 'To bring something back to mind.', createdAt: '2026-08-01T10:00:00.000Z' }, 'August 2026 Vocabulary');
  first.saveWords([{ ...added, updatedAt: added.createdAt }]); await syncAll(first, second);
  const rec = recall(first, added.id, { occurredAt: '2026-08-14T10:00:00.000Z' }); await first.syncGoogleDrive();
  recordModeWordSelections(second, second.getWords(), { mode: 'flashcards', now: new Date('2026-08-15T10:00:00.000Z') });
  second.updateWord(added.id, { example: 'Remember to call tomorrow.' }); await syncAll(second, first);
  for (const svc of [first, second]) {
    const m = svc.getWords().find(w => w.id === added.id);
    assert.deepEqual([m.example, m.practiceStats.attempts, m.practiceStats.unaidedRecalled, m.practiceStats.lastUnaidedRecallAt, m.practiceStats.lastAnsweredAt, m.nextReviewDate, m.practiceStats.selections, m.practiceStats.byMode.flashcards.selections, m.practiceStats.byMode.practice.attempts, m.lastExerciseResult],
      ['Remember to call tomorrow.', 1, 1, '2026-08-14T10:00:00.000Z', rec.lastReviewedAt, rec.nextReviewDate, 1, 1, 1, rec.lastExerciseResult]);
  }
  const before = structuredClone(first.getWords()); await syncAll(first, second);
  const reinstalled = makeSvc({ drive, auth: true }); await reinstalled.syncGoogleDrive();
  assert.deepEqual([first.getWords(), second.getWords(), reinstalled.getWords()], [before, before, before]);

  const d2 = new MockDrive(), a = makeSvc({ drive: d2, auth: true }), b = makeSvc({ drive: d2, auth: true });
  const w2 = a.addWord({ word: 'retain', definition: 'To keep something.', createdAt: '2026-08-01T10:00:00.000Z' }, 'August 2026 Vocabulary');
  a.saveWords([{ ...w2, updatedAt: w2.createdAt }]); await syncAll(a, b);
  recall(a, w2.id, { occurredAt: '2026-08-14T10:00:00.000Z' });
  const failed = recall(b, w2.id, { correct: false, producedUnaided: false, occurredAt: '2026-08-15T10:00:00.000Z' });
  await syncAll(a, b, a);
  for (const svc of [a, b]) {
    const m = svc.getWords()[0];
    assert.deepEqual([m.practiceStats.attempts, m.practiceStats.missed, m.practiceStats.lastAnswerCorrect, m.practiceStats.lastUnaidedRecallAt, m.nextReviewDate, m.srs.lastRating, m.mistakes],
      [failed.practiceStats.attempts, 1, false, '2026-08-14T10:00:00.000Z', failed.nextReviewDate, 'again', failed.mistakes]);
  }

  const d3 = new MockDrive(), c = makeSvc({ drive: d3, auth: true });
  const bank = c.addWord({ word: 'bank', definition: 'A financial institution.', createdAt: '2026-08-01T10:00:00.000Z' }, 'August 2026 Vocabulary');
  c.saveWords([{ ...bank, updatedAt: bank.createdAt }]); await c.syncGoogleDrive();
  const p = d3.payloadByName('Dictionary August 2026.json');
  p.words[0] = { ...p.words[0], senseId: 'different-sense', definition: 'Land beside a river.', updatedAt: '2026-08-20T10:00:00.000Z' };
  recall(c, bank.id, { occurredAt: '2026-08-14T10:00:00.000Z' }); await c.syncGoogleDrive();
  assert.deepEqual([c.getWords()[0].senseId, c.getWords()[0].definition, c.getWords()[0].practiceStats, c.getWords()[0].lastReviewedAt], ['different-sense', 'Land beside a river.', undefined, undefined]);
});

test('retired course/language settings & words migrate cleanly, write tombstones, and reject unsupported writes', async () => {
  const s1 = new MemoryStorage();
  s1.setItem('keepvocab_settings', JSON.stringify({
    activeCourseId: 'removed-course', translationLanguage: 'removed-language', dailyGoal: 99, activeNotebook: 'September 2026 Vocabulary', soundEnabled: false, activeLessonId: 'retired-lesson',
    courseProfiles: { english: { dailyGoal: 27, activeNotebook: 'July 2026 Vocabulary', practiceSessionSize: 35, exerciseActivityByDevice: { 'english-device': { '2026-07-20': 4 } }, learningStats: { sessionsCompleted: 7 }, speakingProgress: { 'rent-apartment': { completed: true, updatedAt: '2026-07-20T10:00:00.000Z' } }, activeLessonId: 'retired-lesson' }, 'removed-course': { dailyGoal: 99, reviewActivity: { '2026-07-20': 20 } } }
  }));
  const svc1 = new DriveSyncService(s1), s = svc1.getSettings();
  assert.deepEqual([s.activeCourseId, s.translationLanguage, s.dailyGoal, s.practiceSessionSize, s.activeNotebook, s.soundEnabled, s.learningStats.sessionsCompleted, s.speakingProgress['rent-apartment'].completed, s.reviewActivity, Object.keys(s.courseProfiles), 'activeLessonId' in s, 'activeLessonId' in s.courseProfiles.english, Object.keys(JSON.parse(s1.getItem('keepvocab_settings')).courseProfiles)],
    ['english', 'en', 27, 35, 'July 2026 Vocabulary', false, 7, true, { '2026-07-20': 4 }, ['english'], false, false, ['english']]);
  assert.throws(() => svc1.setActiveCourseId('removed-course'), /Unknown course/);
  assert.throws(() => svc1.updateCourseProfile('removed-course', { dailyGoal: 50 }), /Unknown course/);

  const s2 = new MemoryStorage(), base = { monthYear: 'July 2026', definition: 'An intended meaning.', createdAt: '2026-07-01T10:00:00.000Z' };
  s2.setItem('keepvocab_words_db', JSON.stringify([
    { ...base, id: 'english', word: 'retain', courseId: 'english', languageCode: 'en-US', box: 4, practiceStats: { attempts: 5, recalled: 4, missed: 1 }, translation: 'зберігати', translationLanguage: 'uk' },
    { ...base, id: 'untagged', word: 'legacy', translation: 'old translation', translationLanguage: 'removed-language' },
    { ...base, id: 'removed-course-word', word: 'foreign-one', courseId: 'removed-course', senseId: 'foreign-sense' },
    { ...base, id: 'removed-language-word', word: 'foreign-two', courseId: 'english', languageCode: 'xx' }
  ]));
  const svc2 = new DriveSyncService(s2), reopened = new DriveSyncService(s2);
  assert.deepEqual([svc2.getAllWords().map(w => w.id), svc2.getWords()[0].box, svc2.getWords()[0].practiceStats.recalled, svc2.getWords()[0].translation, svc2.getWords()[0].translationLanguage, svc2.getWords()[1].translation, svc2.getWords()[1].translationLanguage, svc2.getTombstones().map(x => x.id).sort(), svc2.getTombstones().find(x => x.id === 'removed-course-word').senseId, reopened.getTombstones().length],
    [['english', 'untagged'], 4, 4, 'зберігати', 'uk', '', 'en', ['removed-course-word', 'removed-language-word'], 'foreign-sense', 2]);
  assert.ok(svc2.getTombstones().every(x => x.monthYear === 'July 2026' && Number.isFinite(Date.parse(x.deletedAt))));
  assert.throws(() => reopened.addWord({ word: 'foreign', definition: 'Meaning.', courseId: 'removed-course' }), /valid meaning/);
  assert.throws(() => reopened.addWord({ word: 'foreign', definition: 'Meaning.', languageCode: 'xx' }), /valid meaning/);

  const drive = new MockDrive(), orig = makeSvc({ drive, auth: true });
  const english = orig.addWord({ word: 'restore', definition: 'To bring back.', translation: 'відновлювати' }, 'July 2026 Vocabulary');
  await orig.syncGoogleDrive();
  drive.payloadByName('Dictionary July 2026.json').words.push({ ...english, id: 'unsupported-course', word: 'foreign-one', courseId: 'removed-course' }, { ...english, id: 'unsupported-language', word: 'foreign-two', languageCode: 'xx' });
  Object.assign(drive.payloadByName('KeepVocab Settings.json').settings, { activeCourseId: 'removed-course', translationLanguage: 'removed-language' });
  drive.payloadByName('KeepVocab Settings.json').settings.courseProfiles['removed-course'] = { dailyGoal: 99 };
  const restored = makeSvc({ drive, auth: true }); await restored.syncGoogleDrive();
  const cleaned = drive.payloadByName('Dictionary July 2026.json');
  assert.deepEqual([restored.getAllWords().map(w => w.id), restored.getWords()[0].translation, restored.getActiveCourseId(), restored.getSettings().translationLanguage, Object.keys(restored.getSettings().courseProfiles), restored.getTombstones().map(x => x.id).sort(), cleaned.words.map(w => w.id), cleaned.tombstones.map(x => x.id).sort()],
    [[english.id], 'відновлювати', 'english', 'en', ['english'], ['unsupported-course', 'unsupported-language'], [english.id], ['unsupported-course', 'unsupported-language']]);
  await restored.syncGoogleDrive(); assert.deepEqual(restored.getAllWords().map(w => w.id), [english.id]);
});

test('English/Ukrainian translation preferences roundtrip, preserve explicit markers, and sanitize corrupt values', async () => {
  const drive = new MockDrive(), storage = new MemoryStorage(), orig = makeSvc({ drive, storage, auth: true });
  assert.deepEqual([orig.getSettings().translationLanguage, getTranslationLanguage(storage), getTranslationName(storage), isUkrainianTranslationEnabled(storage)], ['en', 'en', 'English', false]);
  const word = orig.addWord({ word: 'keep', definition: 'To retain.', translation: 'зберігати', translationLanguage: 'uk' }, 'July 2026 Vocabulary');
  const plain = orig.addWord({ word: 'plain', definition: 'Easy to understand.', translation: 'Easy to understand.', translationLanguage: 'en' }, 'July 2026 Vocabulary');
  assert.deepEqual([orig.updateWord(word.id, { translation: 'тримати' }).translationLanguage, orig.updateWord(plain.id, { definition: 'Clearly understood.' }).translationLanguage], ['uk', 'en']);
  for (const lang of ['uk', 'en']) {
    orig.updateSettings({ translationLanguage: lang, dailyGoal: 25 });
    assert.deepEqual([JSON.parse(storage.getItem('keepvocab_settings')).translationLanguage, getTranslationLanguage(storage), getTranslationName(storage), isUkrainianTranslationEnabled(storage)], [lang, lang, lang === 'uk' ? 'Ukrainian' : 'English', lang === 'uk']);
    await orig.syncGoogleDrive();
    assert.equal(drive.payloadByName('KeepVocab Settings.json').settings.translationLanguage, lang);
    const rs = new MemoryStorage(), restored = makeSvc({ drive, storage: rs, auth: true }); await restored.syncGoogleDrive();
    const rw = restored.getWords().find(x => x.id === word.id), rp = restored.getWords().find(x => x.id === plain.id);
    assert.deepEqual([restored.getSettings().translationLanguage, getTranslationLanguage(rs), restored.getSettings().dailyGoal, rw.translation, rw.translationLanguage, rp.translation, rp.translationLanguage], [lang, lang, 25, 'тримати', 'uk', 'Easy to understand.', 'en']);
  }
  const mSvc = new DriveSyncService(new MemoryStorage()), wifi = mSvc.addWord({ word: 'wifi', definition: 'Wireless internet access.', translation: 'Wi-Fi', translationLanguage: 'uk' });
  assert.deepEqual([mSvc.updateWord(wifi.id, { example: 'The hotel has wifi.' }).translation, mSvc.getWords()[0].translationLanguage, mSvc.updateWord(wifi.id, { translation: 'USB', translationLanguage: 'uk' }).translation, mSvc.getWords()[0].translationLanguage, mSvc.updateWord(wifi.id, { translation: '' }).translationLanguage], ['Wi-Fi', 'uk', 'USB', 'uk', 'en']);
  const badStorage = new MemoryStorage();
  for (const saved of [null, 'not JSON', '{}', '{"translationLanguage":"removed-language"}']) {
    if (saved === null) badStorage.removeItem('keepvocab_settings'); else badStorage.setItem('keepvocab_settings', saved);
    assert.deepEqual([getTranslationLanguage(badStorage), getTranslationName(badStorage), isUkrainianTranslationEnabled(badStorage)], ['en', 'English', false]);
  }
  const badSvc = new DriveSyncService(badStorage); badSvc.updateSettings({ translationLanguage: 'removed-language' });
  assert.equal(badSvc.getSettings().translationLanguage, 'en');
});

test('mergeDriveSettings merges speaking lessons, own timestamps, phrase retention, legacy & multi-device activity', async () => {
  const local = { activeCourseId: 'english', updatedAt: '2026-08-25T10:00:00.000Z', courseProfiles: { english: { updatedAt: '2026-08-25T10:00:00.000Z', dailyGoal: 27, exerciseActivityByDevice: { 'device-a': { '2026-08-20': 2 } }, speakingProgress: { completed: ['rent-apartment', 'support-friend'], level: 'B1', weeklyGoal: 3, lastLessonId: 'support-friend', lastCompletedAt: '2026-08-25T09:00:00.000Z' } } } };
  const remote = { activeCourseId: 'removed-course', updatedAt: '2026-08-26T10:00:00.000Z', dailyGoal: 99, courseProfiles: { english: { updatedAt: '2026-08-26T10:00:00.000Z', dailyGoal: 25, exerciseActivityByDevice: { 'device-a': { '2026-08-20': 1 }, 'device-b': { '2026-08-20': 3 } }, speakingProgress: { completed: ['rent-apartment', 'present-idea'], level: 'B2', weeklyGoal: 5, lastLessonId: 'present-idea', lastCompletedAt: '2026-08-26T09:00:00.000Z' } }, 'removed-course': { reviewActivity: { '2026-08-20': 50 } } } };
  const before = structuredClone({ local, remote }), merged = mergeDriveSettings(local, remote);
  assert.deepEqual([merged.dailyGoal, merged.speakingProgress.completed, merged.speakingProgress.level, merged.speakingProgress.weeklyGoal, merged.speakingProgress.lastLessonId, merged.speakingProgress.lastCompletedAt, merged.reviewActivity, merged.exerciseActivityByDevice, merged.translationLanguage, Object.keys(merged.courseProfiles), mergeDriveSettings(merged, remote).speakingProgress, mergeDriveSettings(remote, local).speakingProgress, { local, remote }],
    [25, ['rent-apartment', 'present-idea', 'support-friend'], 'B2', 5, 'present-idea', '2026-08-26T09:00:00.000Z', { '2026-08-20': 5 }, { 'device-a': { '2026-08-20': 2 }, 'device-b': { '2026-08-20': 3 } }, 'en', ['english'], merged.speakingProgress, merged.speakingProgress, before]);

  const tsM = mergeDriveSettings(
    { updatedAt: '2026-08-27T10:00:00.000Z', courseProfiles: { english: { updatedAt: '2026-08-27T10:00:00.000Z', speakingProgress: { updatedAt: '2026-08-24T10:00:00.000Z', completed: ['rent-apartment'], level: 'B1', lastLessonId: 'rent-apartment', lastCompletedAt: '2026-08-24T09:00:00.000Z' } } } },
    { updatedAt: '2026-08-26T10:00:00.000Z', courseProfiles: { english: { updatedAt: '2026-08-26T10:00:00.000Z', speakingProgress: { updatedAt: '2026-08-26T10:00:00.000Z', completed: ['present-idea'], level: 'B2', lastLessonId: 'present-idea', lastCompletedAt: '2026-08-26T09:00:00.000Z' } } } }
  ).speakingProgress;
  assert.deepEqual([tsM.level, tsM.lastLessonId, tsM.updatedAt, tsM.lastCompletedAt, tsM.completed], ['B2', 'present-idea', '2026-08-26T10:00:00.000Z', '2026-08-26T09:00:00.000Z', ['present-idea', 'rent-apartment']]);

  const pLoc = { courseProfiles: { english: { updatedAt: '2026-08-27T10:00:00.000Z', speakingProgress: { completed: ['rent-apartment'], phraseProgress: { shared: { exposures: 5, successes: 4, streak: 3, lastPracticedAt: '2026-08-25T10:00:00.000Z', nextReviewAt: '2026-09-01T10:00:00.000Z' }, localOnly: { exposures: 1, successes: 1, streak: 1, lastPracticedAt: '2026-08-23T10:00:00.000Z', nextReviewAt: '2026-08-24T10:00:00.000Z' } } } } } };
  const pRem = { courseProfiles: { english: { updatedAt: '2026-08-26T10:00:00.000Z', speakingProgress: { completed: ['present-idea'], phraseProgress: { shared: { exposures: 3, successes: 2, streak: 0, lastPracticedAt: '2026-08-26T10:00:00.000Z', nextReviewAt: '2026-08-27T10:00:00.000Z' }, remoteOnly: { exposures: 2, successes: 2, streak: 2, lastPracticedAt: '2026-08-22T10:00:00.000Z', nextReviewAt: '2026-08-25T10:00:00.000Z' } } } } } };
  const pm = mergeDriveSettings(pLoc, pRem), ph = pm.speakingProgress.phraseProgress;
  assert.deepEqual([Object.keys(ph).sort(), ph.shared.exposures, ph.shared.successes, ph.shared.streak, ph.shared.lastPracticedAt, ph.shared.nextReviewAt, ph.localOnly, ph.remoteOnly, mergeDriveSettings(pm, pRem).speakingProgress, mergeDriveSettings(pRem, pLoc).speakingProgress],
    [['localOnly', 'remoteOnly', 'shared'], 5, 4, 0, '2026-08-26T10:00:00.000Z', '2026-08-27T10:00:00.000Z', pLoc.courseProfiles.english.speakingProgress.phraseProgress.localOnly, pRem.courseProfiles.english.speakingProgress.phraseProgress.remoteOnly, pm.speakingProgress, pm.speakingProgress]);

  const legacy = mergeDriveSettings({ reviewActivity: { '2026-08-20': 2 }, updatedAt: '2026-08-20T20:00:00.000Z' }, { reviewActivity: { '2026-08-20': 3, '2026-08-19': 1 }, updatedAt: '2026-08-20T21:00:00.000Z' });
  assert.deepEqual([legacy.exerciseActivityByDevice.legacy, legacy.reviewActivity, legacy.dailyStreak], [{ '2026-08-20': 3, '2026-08-19': 1 }, { '2026-08-20': 3, '2026-08-19': 1 }, 0]);

  const drive = new MockDrive(), day = new Date(2026, 7, 21, 12), s1 = new MemoryStorage(), s2 = new MemoryStorage();
  s1.setItem('keepvocab_device_id', 'device-a'); s2.setItem('keepvocab_device_id', 'device-b');
  const dev1 = makeSvc({ drive, storage: s1, auth: true }), dev2 = makeSvc({ drive, storage: s2, auth: true });
  dev1.recordReview(day); dev1.recordReview(day); await syncAll(dev1, dev2);
  dev2.recordReview(day); dev2.recordReview(day); dev2.recordReview(day); await syncAll(dev2, dev1, dev2);
  for (const svc of [dev1, dev2]) { const st = svc.getSettings(); assert.deepEqual([st.reviewActivity['2026-08-21'], st.lastReviewDate, st.reviewsToday, st.exerciseActivityByDevice['device-a']['2026-08-21'], st.exerciseActivityByDevice['device-b']['2026-08-21']], [5, '2026-08-21', 0, 2, 3]); }
  assert.equal(drive.payloadByName('KeepVocab Settings.json').settings.reviewActivity['2026-08-21'], 5);
});

test('Drive strips device API keys on sync, keeps local keys on older backups, and sanitizes legacy copies', async () => {
  const drive = new MockDrive(), os = new MemoryStorage();
  saveGeminiSettings({ apiKey: 'AIza-drive-backed-key-123456789', textModel: 'gemini-3.1-flash-lite' }, os, { silent: true });
  saveImageProviderSettings({ provider: 'pexels', pexelsApiKey: 'pexels-drive-backed-key-123456789', updatedAt: '2026-08-21T10:00:00.000Z' }, os, { silent: true });
  const orig = makeSvc({ drive, storage: os, auth: true }); orig.saveWords([], { silent: true });
  orig.addWord({ word: 'restore', partOfSpeech: 'verb', definition: 'To bring back.' }, 'July 2026 Vocabulary');
  await orig.syncGoogleDrive();
  const payload = drive.payloadByName('KeepVocab Settings.json'), rs = new MemoryStorage();
  await makeSvc({ drive, storage: rs, auth: true }).syncGoogleDrive();
  assert.deepEqual([payload.googleAiStudio.apiKey, payload.googleAiStudio.textModel, payload.imageSearchProvider.provider, payload.imageSearchProvider.pexelsApiKey, getGeminiSettings(rs).apiKey, getGeminiSettings(os).apiKey, getImageProviderSettings(rs).provider, getImageProviderSettings(rs).pexelsApiKey, getImageProviderSettings(os).pexelsApiKey],
    [undefined, 'gemini-3.1-flash-lite', 'pexels', undefined, '', 'AIza-drive-backed-key-123456789', 'pexels', '', 'pexels-drive-backed-key-123456789']);

  const olderDrive = new MockDrive(), older = makeSvc({ drive: olderDrive, auth: true }), cs = new MemoryStorage();
  older.saveWords([], { silent: true }); older.addWord({ word: 'legacy', partOfSpeech: 'noun', definition: 'Something inherited from the past.' }, 'July 2026 Vocabulary');
  await older.syncGoogleDrive(); assert.equal(olderDrive.payloadByName('KeepVocab Settings.json').googleAiStudio, undefined);
  saveGeminiSettings({ apiKey: 'AIza-local-key-survives-123456789' }, cs, { silent: true });
  await makeSvc({ drive: olderDrive, storage: cs, auth: true }).syncGoogleDrive();
  assert.deepEqual([getGeminiSettings(cs).apiKey, olderDrive.payloadByName('KeepVocab Settings.json').googleAiStudio.apiKey], ['AIza-local-key-survives-123456789', undefined]);

  const local = new MemoryStorage(), fresh = new MemoryStorage();
  saveGeminiSettings({ apiKey: 'AIza-local-device-key-123456789' }, local, { silent: true });
  saveImageProviderSettings({ provider: 'openverse', pexelsApiKey: 'local-pexels-key' }, local, { silent: true });
  const gem = { apiKey: 'AIza-old-remote-key-123456789', textModel: 'remote-model' }, pex = { pexelsApiKey: 'remote-pexels-key', provider: 'pexels' };
  restoreGeminiBackupRecord(gem, local); restoreImageProviderBackupRecord(pex, local);
  restoreGeminiBackupRecord(gem, fresh); restoreImageProviderBackupRecord(pex, fresh);
  assert.deepEqual([getGeminiSettings(local).apiKey, getImageProviderSettings(local).pexelsApiKey, getGeminiSettings(local).textModel, getGeminiSettings(fresh).apiKey, getImageProviderSettings(fresh).pexelsApiKey],
    ['AIza-local-device-key-123456789', 'local-pexels-key', 'remote-model', '', '']);

  const d2 = new MockDrive({ presetFolder: true }), st2 = new MemoryStorage();
  saveGeminiSettings({ apiKey: 'AIza-local-device-key-123456789' }, st2, { silent: true });
  saveImageProviderSettings({ provider: 'openverse', pexelsApiKey: 'local-pexels-key' }, st2, { silent: true });
  const svc = makeSvc({ drive: d2, storage: st2, auth: true });
  const word = svc.addWord({ word: 'private', definition: 'Belonging to a particular person.', partOfSpeech: 'adjective', providerMetadata: { apiKey: 'word-secret', token: 'legitimate-token-field' } });
  assert.equal(svc.getWords().find(r => r.id === word.id).providerMetadata.apiKey, 'word-secret');
  svc.updateSettings({ nestedProvider: { apiKey: 'settings-secret', secret: 'legitimate-secret-field' } }, { silent: true });
  for (const [i, modifiedTime] of ['2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z'].entries()) {
    const id = `legacy-settings-${i}`;
    d2.files.set(id, { metadata: { id, modifiedTime, appProperties: { kind: 'settings' } }, payload: { schemaVersion: 2, settings: { ...svc.getSettings(), nestedProvider: { refreshToken: 'legacy-refresh-secret', token: 'ordinary-token', secret: 'legitimate-secret-field' } }, googleAiStudio: { apiKey: 'legacy-gemini-secret', textModel: `remote-model-${i}`, updatedAt: modifiedTime }, imageSearchProvider: { provider: 'pexels', pexelsApiKey: 'legacy-pexels-secret', updatedAt: modifiedTime } } });
  }
  d2.files.set('legacy-month', { metadata: { id: 'legacy-month', appProperties: { kind: 'month', monthYear: word.monthYear } }, payload: { schemaVersion: 2, monthYear: word.monthYear, words: [{ ...word, updatedAt: '2000-01-01T00:00:00.000Z', providerMetadata: { apiKey: 'legacy-word-secret', token: 'ordinary-token' } }], tombstones: [] } });
  await svc.syncGoogleDrive();
  assert.deepEqual([getGeminiSettings(st2).apiKey, getImageProviderSettings(st2).pexelsApiKey, getGeminiSettings(st2).textModel, getImageProviderSettings(st2).provider], ['AIza-local-device-key-123456789', 'local-pexels-key', 'remote-model-1', 'pexels']);
  const uploaded = JSON.stringify([...d2.files.values()]);
  for (const secret of ['AIza-local-device-key-123456789', 'local-pexels-key', 'word-secret', 'settings-secret', 'legacy-refresh-secret', 'legacy-gemini-secret', 'legacy-pexels-secret', 'legacy-word-secret']) assert.equal(uploaded.includes(secret), false, secret);
  for (const kept of ['ordinary-token', 'legitimate-token-field', 'legitimate-secret-field']) assert.ok(uploaded.includes(kept));
  for (const id of ['legacy-settings-0', 'legacy-settings-1', 'legacy-month']) assert.ok(d2.calls.some(c => c.parsed.pathname.endsWith(`/${id}`) && c.options.method === 'PATCH'));
  const rs2 = new MemoryStorage(); await makeSvc({ drive: d2, storage: rs2, auth: true }).syncGoogleDrive();
  assert.deepEqual([getGeminiSettings(rs2).apiKey, getImageProviderSettings(rs2).pexelsApiKey], ['', '']);
});

test('ETag rules: If-Match protects concurrent edits, missing ETag skips legacy cleanup only, foreign shards untouched', async () => {
  for (const fileId of ['primary-settings', 'duplicate-settings']) {
    const drive = new MockDrive({ presetFolder: true, files: ['primary-settings', 'duplicate-settings'].map((id, i) => ({ metadata: { id, modifiedTime: `2026-11-${12 - i}T00:00:00.000Z`, appProperties: { kind: 'settings' } }, payload: { schemaVersion: 2, settings: { dailyGoal: 20 }, googleAiStudio: { apiKey: 'legacy-secret' } } })) });
    const svc = makeSvc({ drive, auth: true });
    drive.beforePatch = async id => { if (id !== fileId) return; const f = drive.files.get(id); f.revision = 2; f.payload.settings.dailyGoal = 99; drive.beforePatch = null; };
    await svc.syncGoogleDrive();
    assert.deepEqual([drive.files.get(fileId).payload.settings.dailyGoal, drive.files.get(fileId).payload.googleAiStudio.apiKey, drive.calls.find(c => c.parsed.pathname.endsWith(`/${fileId}`) && c.options.method === 'PATCH').options.headers['If-Match']], [99, 'legacy-secret', '"1"']);
    await svc.syncGoogleDrive(); assert.equal(drive.files.get(fileId).payload.googleAiStudio.apiKey, undefined);
  }
  const d1 = new MockDrive({ presetFolder: true }), s1 = makeSvc({ drive: d1, auth: true }); await s1.syncGoogleDrive();
  const leg = [...d1.files.values()].find(f => f.metadata.appProperties.kind === 'settings'); leg.payload.googleAiStudio = { apiKey: 'legacy-secret' }; d1.omitEtags = true;
  const n0 = d1.calls.length; await s1.syncGoogleDrive();
  assert.deepEqual([leg.payload.googleAiStudio.apiKey, d1.calls.slice(n0).some(c => c.options.method === 'PATCH'), getGeminiSettings(s1.storage).apiKey], ['legacy-secret', false, '']);
  const d2 = new MockDrive({ presetFolder: true }); d2.omitEtags = true; const s2 = makeSvc({ drive: d2, auth: true });
  d2.files.set('legacy', { metadata: { id: 'legacy', appProperties: { kind: 'settings' } }, payload: { schemaVersion: 2, settings: { ...s2.getSettings(), updatedAt: '2000-01-01T00:00:00.000Z' }, googleAiStudio: { apiKey: 'legacy-secret' } } });
  s2.updateSettings({ dailyGoal: 35 }, { silent: true }); await s2.syncGoogleDrive();
  assert.deepEqual([d2.files.get('legacy').payload.settings.dailyGoal, d2.files.get('legacy').payload.googleAiStudio.apiKey], [35, undefined]);
  const d3 = new MockDrive({ presetFolder: true, files: [
    { metadata: { id: 'foreign-reviews', appProperties: { kind: 'reviews', deviceId: 'other-device' } }, payload: { schemaVersion: 2, events: [], apiKey: 'unexpected-legacy-secret' } },
    { metadata: { id: 'foreign-images', appProperties: { kind: 'image-feedback-v2', deviceId: 'other-device', part: '000000' } }, payload: { formatVersion: 2, records: [], apiKey: 'unexpected-legacy-secret' } }
  ] });
  await makeSvc({ drive: d3, auth: true }).syncGoogleDrive();
  assert.equal(d3.calls.some(c => c.options.method === 'PATCH' && ['foreign-reviews', 'foreign-images'].includes(c.parsed.pathname.split('/').pop())), false);
});

test('tombstones, in-place edits, explicit API errors, >1,000-file pagination, and sharded review histories', async () => {
  const drive = new MockDrive(), svc = makeSvc({ drive, auth: true }); svc.saveWords([], { silent: true });
  const keep = svc.addWord({ word: 'retain', partOfSpeech: 'verb', definition: 'To keep.' }, 'July 2026 Vocabulary');
  const remove = svc.addWord({ word: 'discard', partOfSpeech: 'verb', definition: 'To throw away.' }, 'July 2026 Vocabulary');
  await svc.syncGoogleDrive();
  const beforeId = drive.payloadByName('Dictionary July 2026.json').words.find(w => w.id === keep.id).id;
  assert.equal(svc.deleteWord(remove.id), true); await new Promise(r => setTimeout(r, 5));
  svc.updateWord(keep.id, { definition: 'To furnish, afford, or produce.' });
  const rSync = await svc.syncGoogleDrive(), payload = drive.payloadByName('Dictionary July 2026.json'), reinstalled = makeSvc({ drive, auth: true });
  await reinstalled.syncGoogleDrive();
  assert.deepEqual([rSync.updatedFiles, payload.words.length, payload.words[0].id, payload.words[0].definition, payload.words.some(w => w.id === remove.id), payload.tombstones.some(x => x.id === remove.id), reinstalled.getWords().map(w => w.id)],
    [1, 1, beforeId, 'To furnish, afford, or produce.', false, true, [keep.id]]);
  await assert.rejects(() => makeSvc({ auth: true, fetchFn: async () => res({ error: { message: 'Permission missing' } }, 403) }).syncGoogleDrive(), /Drive access was denied.*Permission missing/);

  const reqs = [], first = Array.from({ length: 1000 }, (_, i) => ({ id: `file-${i}` })), last = Array.from({ length: 5 }, (_, i) => ({ id: `file-${1000 + i}` }));
  const pSvc = makeSvc({ auth: true, fetchFn: async url => { const p = new URL(url); reqs.push(p); const tok = p.searchParams.get('pageToken'); return res(!tok ? { files: first, nextPageToken: 'empty page/+' } : tok === 'empty page/+' ? { files: [], nextPageToken: 'final page' } : { files: last }); } });
  assert.deepEqual(await pSvc.listFiles("trashed=false and 'folder' in parents"), [...first, ...last]);
  assert.deepEqual(reqs.map(u => u.searchParams.get('pageToken')), [null, 'empty page/+', 'final page']);
  assert.ok(reqs.every(u => u.searchParams.get('q') === "trashed=false and 'folder' in parents" && u.searchParams.get('fields').includes('nextPageToken') && u.searchParams.get('pageSize') === '1000'));

  const dRev = new MockDrive(), dev1 = makeSvc({ drive: dRev, auth: true }), dev2 = makeSvc({ drive: dRev, auth: true });
  const [added] = dev1.addWords([{ word: 'restrain', definition: 'To keep a feeling under control.', createdAt: '2026-08-01T10:00:00Z' }], 'August 2026');
  await syncAll(dev1, dev2);
  recall(dev1, added.id, { id: 'offline-first', exerciseType: 'typed-recall', occurredAt: '2026-08-14T10:00:00Z' });
  recall(dev2, added.id, { id: 'offline-second', exerciseType: 'typed-recall', correct: false, producedUnaided: false, occurredAt: '2026-08-15T10:00:00Z' });
  await syncAll(dev1, dev2, dev1);
  assert.equal([...dRev.files.values()].filter(i => i.metadata.appProperties?.kind === 'reviews').length, 2);
  for (const s of [dev1, dev2]) assert.deepEqual([(await s.getReviewEvents()).length, s.getWords()[0].srs.cards.recall.reps], [2, 2]);
  const restRev = makeSvc({ drive: dRev, auth: true }); await restRev.syncGoogleDrive();
  assert.deepEqual([(await restRev.getReviewEvents()).length, [...dRev.files.values()].filter(i => i.metadata.appProperties?.kind === 'reviews').length], [2, 2]);

  const dMid = new MockDrive(), sMid = makeSvc({ drive: dMid, auth: true });
  const [w] = sMid.addWords([{ word: 'restrain', definition: 'To control a feeling.' }], 'October 2026');
  await sMid.syncGoogleDrive(); sMid.updateSettings({ dailyGoal: 21 });
  const origUpdate = sMid.updateJsonFile.bind(sMid); let answered = false;
  sMid.updateJsonFile = async (...args) => { if (!answered) { answered = true; recall(sMid, w.id, { id: 'during-sync', exerciseType: 'typed-recall' }); } return origUpdate(...args); };
  await sMid.syncGoogleDrive();
  assert.deepEqual([answered, sMid.getWords()[0].practiceStats.attempts, sMid.getWords()[0].srs.cards.recall.reps, sMid.getSettings().reviewsToday, (await sMid.getReviewEvents()).length], [true, 1, 1, 1, 1]);
  await sMid.syncGoogleDrive(); assert.equal([...dMid.files.values()].find(i => i.metadata.appProperties?.kind === 'reviews').payload.events[0].id, 'during-sync');
});

test('web silent renewal, Android native chooser, token persistence/expiry/retry, and legacy status migrations', async () => {
  const svc = makeSvc({ drive: new MockDrive({ userinfoEmail: 'learner@example.com' }) });
  svc.setDriveStatus({ isConnected: false, remembered: true, email: 'learner@example.com' });
  let reqPrompt = null, reqScope = null, reqClientId = null;
  await withGoogle({ initTokenClient(cfg) { reqScope = cfg.scope; reqClientId = cfg.client_id; return { requestAccessToken({ prompt }) { reqPrompt = prompt; cfg.callback({ access_token: 'renewed-token', expires_in: 3600 }); } }; }, revoke(_t, cb) { cb(); } }, async () => {
    const r = await svc.resumeGoogleDrive();
    assert.deepEqual([reqPrompt, reqClientId, r.folderName, svc.getDriveStatus().isConnected, svc.getDriveStatus().remembered], ['none', GOOGLE_WEB_CLIENT_ID, 'KeepVocab Dictionary Backup', true, true]);
    assert.match(reqScope, /auth\/drive\.file/); svc.disconnectGoogleDrive(); assert.equal(svc.getDriveStatus().remembered, false);
  });
  const aCalls = [], aSvc = makeSvc({ drive: new MockDrive({ userinfoEmail: 'android@example.com' }) });
  await withAndroid({ async authorize(opts) { aCalls.push(opts); return { accessToken: 'native-android-token', expiresIn: 3600 }; }, async revoke() {} }, async () => {
    assert.equal(usesNativeGoogleAuthorization(), true); const r = await aSvc.connectGoogleDrive();
    assert.deepEqual([aCalls, r.folderName, aSvc.getGoogleClientId(), aSvc.getDriveStatus().isConnected, aSvc.accessToken], [[{ interactive: true }], 'KeepVocab Dictionary Backup', GOOGLE_WEB_CLIENT_ID, true, 'native-android-token']);
  });
  const s1 = new MemoryStorage(), page1 = makeSvc({ storage: s1 });
  page1.setDriveStatus({ isConnected: true, remembered: true, email: 'learner@example.com' }); page1.acceptGoogleToken({ access_token: 'saved-short-lived-token', expires_in: 3600 });
  const reloaded = makeSvc({ storage: s1 }); assert.ok(reloaded.tokenExpiresAt > Date.now());
  assert.deepEqual([reloaded.accessToken, reloaded.getDriveStatus().isConnected, reloaded.getDriveStatus().email], ['saved-short-lived-token', true, 'learner@example.com']);
  reloaded.disconnectGoogleDrive(false);
  assert.deepEqual([s1.getItem('keepvocab_drive_token'), reloaded.getDriveStatus().isConnected, reloaded.getDriveStatus().remembered], [null, false, false]);
  const s2 = new MemoryStorage(); s2.setItem('keepvocab_drive_auth', JSON.stringify({ isConnected: true, remembered: true, email: 'learner@example.com' })); s2.setItem('keepvocab_drive_token', JSON.stringify({ accessToken: 'expired-token', expiresAt: Date.now() - 1 }));
  const expSvc = makeSvc({ storage: s2 });
  assert.deepEqual([expSvc.getDriveStatus().isConnected, expSvc.getDriveStatus().remembered, s2.getItem('keepvocab_drive_token')], [false, true, null]);
  const s3 = new MemoryStorage(); s3.setItem('keepvocab_drive_auth', JSON.stringify({ isConnected: false, remembered: true, email: 'learner@example.com', lastError: 'Your Google Drive session expired. Renewing access is required.' }));
  const banSvc = makeSvc({ storage: s3 }); assert.deepEqual([banSvc.getDriveStatus().remembered, banSvc.getDriveStatus().lastError], [true, null]);
  const s4 = new MemoryStorage(); s4.setItem('keepvocab_drive_auth', JSON.stringify({ isConnected: true, email: 'learner@example.com', lastSynced: '2026-07-23T00:00:00.000Z', folderId: 'folder-1' }));
  assert.equal(makeSvc({ storage: s4 }).getDriveStatus().remembered, true);

  const h1 = [], rCalls = [], eSvc = makeSvc({ fetchFn: async (_u, opts) => (h1.push(opts.headers.Authorization), res({ ok: true })) });
  eSvc.setDriveStatus({ isConnected: true, remembered: true, email: 'learner@example.com' }); eSvc.accessToken = 'expired-token'; eSvc.tokenExpiresAt = Date.now() - 1;
  await withAndroid({ async authorize(opts) { rCalls.push(opts); return { accessToken: 'renewed-token', expiresIn: 3600 }; } }, () => eSvc.authorizedFetch('https://www.googleapis.com/drive/v3/files'));
  assert.deepEqual([rCalls, h1, eSvc.getDriveStatus().isConnected, eSvc.getDriveStatus().lastError], [[{ interactive: false }], ['Bearer renewed-token'], true, null]);
  const h2 = [], rSvc = makeSvc({ fetchFn: async (_u, opts) => (h2.push(opts.headers.Authorization), h2.length === 1 ? res({ error: { message: 'Invalid Credentials' } }, 401) : res({ files: [] })) });
  rSvc.setDriveStatus({ isConnected: true, remembered: true, email: 'learner@example.com' }); rSvc.accessToken = 'rejected-token'; rSvc.tokenExpiresAt = Date.now() + 60_000;
  await withAndroid({ async authorize() { return { accessToken: 'replacement-token', expiresIn: 3600 }; } }, async () => { assert.equal((await rSvc.authorizedFetch('https://www.googleapis.com/drive/v3/files')).status, 200); });
  assert.deepEqual([h2, rSvc.getDriveStatus().isConnected], [['Bearer rejected-token', 'Bearer replacement-token'], true]);
});

test('disconnect cancels in-flight resume, 401 renewal, stale renewal race, and in-flight sync; transient blips preserve auto-backup', async () => {
  const svc1 = makeSvc({ fetchFn: () => assert.fail('Cancelled resume must not fetch Drive') }); svc1.setDriveStatus({ isConnected: false, remembered: true });
  let c1;
  await withGoogle({ initTokenClient: cfg => ({ requestAccessToken() { c1 = cfg.callback; } }) }, async () => { const rej = assert.rejects(svc1.resumeGoogleDrive(), { code: 'DRIVE_AUTH_CANCELLED' }); svc1.disconnectGoogleDrive(false); c1({ access_token: 'late-token', expires_in: 3600 }); await rej; });
  assert.deepEqual([svc1.getDriveStatus().isConnected, svc1.getDriveStatus().remembered, svc1.accessToken, svc1.storage.getItem('keepvocab_drive_token')], [false, false, null, null]);

  let fetched = 0, c2, sig; const reqP = new Promise(r => { sig = r; });
  const svc2 = makeSvc({ fetchFn: async () => (++fetched, res({ error: { message: 'Expired token' } }, 401)) });
  svc2.setDriveStatus({ isConnected: true, remembered: true }); svc2.acceptGoogleToken({ access_token: 'rejected-token', expires_in: 3600 });
  await withGoogle({ initTokenClient: cfg => ({ requestAccessToken() { c2 = cfg.callback; sig(); } }) }, async () => { const rej = assert.rejects(svc2.authorizedFetch('https://www.googleapis.com/drive/v3/files'), { code: 'DRIVE_AUTH_CANCELLED' }); await reqP; svc2.disconnectGoogleDrive(false); c2({ access_token: 'late-token', expires_in: 3600 }); await rej; });
  assert.deepEqual([fetched, svc2.getDriveStatus().isConnected, svc2.getDriveStatus().remembered], [1, false, false]);

  const d3 = new MockDrive({ presetFolder: true }), svc3 = makeSvc({ drive: d3 }), reqs = []; svc3.setDriveStatus({ isConnected: false, remembered: true });
  await withGoogle({ initTokenClient: cfg => ({ requestAccessToken({ prompt }) { reqs.push({ prompt, complete: cfg.callback }); } }) }, async () => {
    const staleRej = assert.rejects(svc3.renewGoogleToken({ interactive: false }), { code: 'DRIVE_AUTH_CANCELLED' });
    svc3.disconnectGoogleDrive(false); const conn = svc3.connectGoogleDrive();
    assert.deepEqual(reqs.map(r => r.prompt), ['none', 'consent']);
    reqs[1].complete({ access_token: 'new-connection-token', expires_in: 3600 }); await conn;
    reqs[0].complete({ access_token: 'late-stale-token', expires_in: 3600 }); await staleRej;
  });
  assert.deepEqual([svc3.accessToken, svc3.getDriveStatus().isConnected, svc3.getDriveStatus().remembered], ['new-connection-token', true, true]);
  assert.ok(d3.calls.every(c => c.options.headers.Authorization === 'Bearer new-connection-token'));

  const d4 = new MockDrive({ presetFolder: true }), svc4 = makeSvc({ drive: d4 });
  svc4.setDriveStatus({ isConnected: true, remembered: true }); svc4.acceptGoogleToken({ access_token: 'live-token', expires_in: 3600 });
  const create = svc4.createJsonFile.bind(svc4);
  svc4.createJsonFile = async (...args) => { const r = await create(...args); if (args[2] === 'settings') svc4.disconnectGoogleDrive(false); return r; };
  await assert.rejects(svc4.syncGoogleDrive(), { code: 'DRIVE_AUTH_CANCELLED' });
  assert.deepEqual([svc4.getDriveStatus().isConnected, svc4.getDriveStatus().remembered, svc4.accessToken], [false, false, null]);

  const svc5 = makeSvc({ fetchFn: async () => { throw new TypeError('Failed to fetch'); } }), hints = [];
  svc5.setDriveStatus({ isConnected: false, remembered: true, email: 'learner@example.com' }); assert.equal(svc5.getDriveStatus().autoBackupActive, true);
  await withGoogle({ initTokenClient(cfg) { hints.push(cfg.hint); return { requestAccessToken({ hint }) { hints.push(hint); cfg.error_callback({ type: 'network_error', message: 'Failed to fetch' }); } }; } }, () => assert.rejects(svc5.resumeGoogleDrive(), /Failed to fetch/i));
  assert.deepEqual([hints, svc5.getDriveStatus().remembered, svc5.getDriveStatus().lastError, svc5.getDriveStatus().autoBackupActive], [['learner@example.com', 'learner@example.com'], true, null, true]);
});

test('background scheduler renews after token expiry, throttles failures, cancels on disconnect; sync policy enforces 1/min & no navigation', async t => {
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  const drive = new MockDrive({ presetFolder: true }), svc = makeSvc({ drive }), prompts = [];
  svc.setDriveStatus({ isConnected: true, remembered: true }); svc.acceptGoogleToken({ access_token: 'initial-token', expires_in: 61 });
  await withGoogle({ initTokenClient: cfg => ({ requestAccessToken({ prompt }) { prompts.push(prompt); cfg.callback({ access_token: 'renewed-token', expires_in: 3600 }); } }) }, async () => {
    const app = makeScheduler(svc); now += 2_000; assert.equal(svc.getDriveStatus().isConnected, false);
    svc.addWord({ word: 'recover', partOfSpeech: 'verb', definition: 'To return to a normal state.' });
    app.changed(); assert.equal(app.timers.length, 1); await app.timers[0].callback();
    assert.deepEqual([prompts, svc.getDriveStatus().isConnected, app.pending()], [['none'], true, false]);
    assert.ok([...drive.files.values()].some(f => f.payload.words?.some(w => w.word === 'recover')) && drive.calls.every(c => c.options.headers.Authorization === 'Bearer renewed-token'));
    now += 3_600_000; app.pull(); await svc.syncPromise; assert.deepEqual(prompts, ['none', 'none']);
  });
  const svc2 = makeSvc({ fetchFn: () => assert.fail('No Drive fetch before authorization') }), failPrompts = [];
  svc2.setDriveStatus({ isConnected: false, remembered: true });
  await withGoogle({ initTokenClient: cfg => ({ requestAccessToken({ prompt }) { failPrompts.push(prompt); cfg.callback({ error: 'interaction_required' }); } }) }, async () => {
    const app2 = makeScheduler(svc2); app2.changed(); await app2.timers[0].callback();
    assert.deepEqual([failPrompts, app2.pending(), app2.timers[1].delay], [['none'], true, DRIVE_SYNC_MIN_INTERVAL_MS]);
    svc2.disconnectGoogleDrive(false); now += DRIVE_SYNC_MIN_INTERVAL_MS; await app2.timers[1].callback(); assert.deepEqual(failPrompts, ['none']);
  });
  assert.deepEqual([DRIVE_SYNC_MIN_INTERVAL_MS, backgroundSyncDelay(10_000, 20_000), backgroundSyncDelay(10_000, 80_000), shouldPullFromDrive(0, 30_000, { resumed: true }), shouldPullFromDrive(0, 61_000, { resumed: true }), shouldPullFromDrive(0, 61_000), shouldPullFromDrive(0, DRIVE_REMOTE_REFRESH_MS)],
    [60_000, 50_000, 1_500, false, true, false, true]);
  const bg = appSource.slice(appSource.indexOf('async function runDriveSync'), appSource.indexOf('function renderConnectionState'));
  assert.doesNotMatch(bg, /navigateTo\(|visibilitychange/);
  for (const pat of [/keepvocab:data-changed/, /hasPendingDriveChanges/, /await driveSync\.resumeGoogleDrive\(\)/, /waitForGoogleIdentity/]) assert.match(bg, pat);
  const refresh = appSource.slice(appSource.indexOf('function setupRemoteProgressRefresh'));
  assert.match(refresh, /visibilitychange/); assert.doesNotMatch(refresh, /navigateTo\(/);
});
