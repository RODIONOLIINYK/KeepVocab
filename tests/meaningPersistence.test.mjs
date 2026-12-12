import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { imageSenseFingerprint, imageSceneRecordFor } from '../js/services/imageSearch.js';
import { applyReviewedExplanations } from '../js/components/MeaningExplanation.js';
import { consolidateEntrySenses } from '../js/services/localSenseGrouping.js';
import { recordExerciseResult } from '../js/services/exerciseResult.js';
import { createEmptyCard, fsrsScheduler, readFsrsConfig, replayWordFsrsHistory, serializeFsrsCard } from '../js/services/srsEngine.js';
import { sourceDefinitionFingerprint } from '../js/services/learningDefinitions.js';
import { reviewHistorySources, indexReviewEvents, reviewEventsForWord } from '../js/services/reviewHistory.js';
import { jsonResponse } from './helpers/testEnv.mjs';

class MeaningDrive {
  folder = null; files = new Map(); calls = []; nextId = 1;
  fetch = async (url, opts = {}) => {
    this.calls.push({ url: String(url), options: opts });
    const parsed = new URL(url), method = opts.method || 'GET', p = parsed.pathname, isG = parsed.hostname === 'www.googleapis.com';
    if (isG && p === '/drive/v3/files' && method === 'GET') {
      const q = parsed.searchParams.get('q') || '';
      return jsonResponse({ files: q.includes("value='folder'") ? (this.folder ? [this.folder] : []) : q.includes("value='data'") ? [...this.files.values()].map(x => x.metadata) : [] });
    }
    if (p === '/drive/v3/files' && method === 'POST') return jsonResponse(this.folder = { id: `folder-${this.nextId++}`, ...JSON.parse(opts.body), modifiedTime: new Date().toISOString() });
    if (isG && p.startsWith('/drive/v3/files/') && parsed.searchParams.get('alt') === 'media') { const id = decodeURIComponent(p.split('/').pop()); return jsonResponse(this.files.get(id)?.payload ?? {}, this.files.has(id) ? 200 : 404); }
    if (isG && p === '/upload/drive/v3/files' && method === 'POST') {
      const b = opts.headers['Content-Type'].match(/boundary=([^;]+)/)?.[1];
      const [metadata, payload] = [...opts.body.matchAll(new RegExp(`Content-Type: application/json(?:; charset=UTF-8)?\\r\\n\\r\\n([\\s\\S]*?)(?=\\r\\n--${b})`, 'g'))].map(m => JSON.parse(m[1]));
      const id = `file-${this.nextId++}`, stored = { metadata: { id, ...metadata, modifiedTime: new Date().toISOString() }, payload };
      this.files.set(id, stored); return jsonResponse(stored.metadata);
    }
    if (isG && p.startsWith('/upload/drive/v3/files/') && method === 'PATCH') {
      const stored = this.files.get(decodeURIComponent(p.split('/').pop()));
      if (!stored) return jsonResponse({ error: { message: 'Missing file' } }, 404);
      stored.payload = JSON.parse(opts.body); stored.metadata.modifiedTime = new Date().toISOString(); return jsonResponse(stored.metadata);
    }
    return jsonResponse({ error: { message: `Unhandled mock request: ${method} ${p}` } }, 500);
  };
  payloadByName = name => [...this.files.values()].find(x => x.metadata.name === name)?.payload;
}
class Backup {
  files = new Map(); nextId = 0;
  attach(p) {
    return Object.assign(p, {
      findOrCreateBackupFolder: async () => ({ id: 'folder' }), listBackupFiles: async () => [...this.files.values()].map(f => structuredClone(f.metadata)),
      downloadJsonFile: async id => structuredClone(this.files.get(id).payload),
      createJsonFile: async (_f, name, kind, payload, monthYear = '', extra = {}) => { const m = { id: `file-${this.nextId++}`, name, modifiedTime: new Date().toISOString(), appProperties: { kind, monthYear, ...extra } }; this.files.set(m.id, { metadata: m, payload: structuredClone(payload) }); return m; },
      updateJsonFile: async (id, payload) => { const f = this.files.get(id); f.payload = structuredClone(payload); f.metadata.modifiedTime = new Date().toISOString(); return f.metadata; }
    });
  }
}

const sourceDefinition = 'Seeming to be correct or likely to be true.', learnerDefinition = 'Believable enough to seem true.';
const example = 'The explanation sounded plausible, so we investigated it further.', notebook = 'May 2026 Vocabulary';
const novDefs = [sourceDefinition, '(formal) ' + sourceDefinition, '(literary) ' + sourceDefinition];
const makeService = storage => new DriveSyncService(storage || new MemoryStorage(), () => { throw new Error('Unexpected network request'); });
const authorize = s => { s.accessToken = 'test-drive-token'; s.tokenExpiresAt = Date.now() + 60_000; };
const freezeClock = t => t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T11:00:00.000Z') });
const sceneRecord = word => ({ version: 1, generatorVersion: '5', fingerprint: imageSenseFingerprint(word), source: 'gemini', scenes: ['person balancing stones beside quiet water', 'hands stacking smooth rocks beside a stream'], generatedAt: '2026-05-12T09:00:00.000Z' });
const learningWord = (overrides = {}) => ({
  id: 'meaning-one', word: 'plausible', partOfSpeech: 'adjective', definition: sourceDefinition, sourceDefinition, example,
  createdAt: '2026-05-01T09:00:00.000Z', lastReviewedAt: '2026-05-10T09:00:00.000Z', nextReviewDate: '2026-05-20T09:00:00.000Z', box: 2, mastered: false,
  srs: { version: 3, repetitions: 8, lapses: 2, scheduledDays: 10, stabilityDays: 10, lastRating: 'again' },
  mastery: { recall: 0.4, recognition: 0.6, lastPracticedAt: '2026-05-10T09:00:00.000Z' },
  mistakes: { incorrectAttempts: 2, consecutiveFailures: 2, recentFailures: ['2026-05-09T09:00:00.000Z', '2026-05-10T09:00:00.000Z'], byExercise: { spelling: 2 }, confusions: { other: 1 } },
  practiceStats: { version: 2, attempts: 8, recalled: 6, missed: 2, successfulRecallDays: 3, recallAttempts: 6, unaidedRecalled: 5, recognitionCorrect: 1, hintsUsed: 1, selections: 6, consecutiveMisses: 2, lastAnswerCorrect: false, lastAnsweredAt: '2026-05-10T09:00:00.000Z', lastMissedAt: '2026-05-10T09:00:00.000Z', lastUnaidedRecallAt: '2026-05-08T09:00:00.000Z', lastSelectedAt: '2026-05-10T09:00:00.000Z', recentResults: [{ correct: false, unaided: false, recallType: 'free-recall', occurredAt: '2026-05-10T09:00:00.000Z' }], byMode: { spelling: { selections: 6, attempts: 5, recalled: 3, missed: 2, lastAnsweredAt: '2026-05-10T09:00:00.000Z' } } },
  productiveSamples: [{ text: 'Her explanation sounded plausible.', correct: true, createdAt: '2026-05-08T09:00:00.000Z', exerciseType: 'use-it' }],
  ...overrides
});
const duplicatePair = service => service.addWords([learningWord(), learningWord({
  id: 'meaning-two', definition: '(formal) ' + sourceDefinition, sourceDefinition: '(formal) ' + sourceDefinition,
  box: 4, lastReviewedAt: '2026-05-12T09:00:00.000Z', nextReviewDate: '2026-05-16T09:00:00.000Z',
  srs: { version: 3, repetitions: 3, lapses: 1, scheduledDays: 4, stabilityDays: 4, lastRating: 'good' },
  mastery: { recall: 0.7, recognition: 0.8, lastPracticedAt: '2026-05-12T09:00:00.000Z' },
  lastExerciseResult: { correct: true, producedUnaided: true, recallType: 'free-recall', occurredAt: '2026-05-12T09:00:00.000Z' },
  mistakes: { incorrectAttempts: 1, consecutiveFailures: 0, recentFailures: ['2026-05-11T09:00:00.000Z'], byExercise: { choose: 1 }, confusions: { other: 2 } },
  practiceStats: { version: 2, attempts: 3, recalled: 2, missed: 1, successfulRecallDays: 2, recallAttempts: 3, unaidedRecalled: 2, recognitionCorrect: 0, hintsUsed: 0, selections: 3, consecutiveMisses: 0, consecutiveCorrect: 2, lastAnswerCorrect: true, lastAnsweredAt: '2026-05-12T09:00:00.000Z', lastCorrectAt: '2026-05-12T09:00:00.000Z', lastUnaidedRecallAt: '2026-05-12T09:00:00.000Z', lastSelectedAt: '2026-05-12T09:00:00.000Z', recentResults: [{ correct: true, unaided: true, recallType: 'free-recall', occurredAt: '2026-05-12T09:00:00.000Z' }], byMode: { spelling: { selections: 3, attempts: 2, recalled: 2, missed: 0, lastAnsweredAt: '2026-05-12T09:00:00.000Z' } } },
  productiveSamples: [{ text: 'We need a plausible reason for the delay.', correct: true, createdAt: '2026-05-12T09:00:00.000Z', exerciseType: 'use-it' }]
})], notebook);
const addNovMeanings = (p, count = 2) => p.addWords(novDefs.slice(0, count).map((definition, i) => ({ id: `meaning-${i}`, word: 'plausible', partOfSpeech: 'adjective', definition, createdAt: '2026-11-01T00:00:00.000Z', nextReviewDate: '2026-11-01T00:00:00.000Z' })), 'November 2026 Vocabulary');
const answer = (p, wordId, day, id = `review-${wordId}-${day}`) => recordExerciseResult({ id, wordId, exerciseType: 'typed-recall', correct: true, producedUnaided: true, recallType: 'free-recall', occurredAt: `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z` }, p);
const replay = (w, events) => replayWordFsrsHistory(w, reviewEventsForWord(w, indexReviewEvents(events)), {}, { sourceFingerprint: sourceDefinitionFingerprint(w) });
const expectedRecall = events => {
  const ordered = [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  const scheduler = fsrsScheduler(readFsrsConfig({}), 'recall');
  let card = createEmptyCard(new Date(ordered[0].occurredAt));
  for (const e of ordered) card = scheduler.next(card, new Date(e.occurredAt), e.grade).card;
  return serializeFsrsCard(card);
};
const stampMerge = (p, ts) => { p.saveWords(p.getWords().map(w => ({ ...w, updatedAt: ts }))); p.saveTombstones(p.getTombstones().map(x => ({ ...x, deletedAt: ts }))); };
const syncAll = async (...ps) => { for (const p of ps) await p.syncGoogleDrive(); };
async function syncPair(t, count = 2, withAnswers = false) {
  freezeClock(t);
  const backup = new Backup(), first = backup.attach(makeService()), originals = addNovMeanings(first, count);
  if (withAnswers) originals.forEach((w, i) => answer(first, w.id, i + 1));
  await first.syncGoogleDrive();
  const second = backup.attach(makeService()); await second.syncGoogleDrive();
  return { backup, first, second, originals };
}

test('source definitions distinguish senses while learner paraphrases cannot create duplicate identities', () => {
  const service = makeService(), saved = service.addWord(learningWord({ definition: learnerDefinition }), notebook);
  assert.equal(saved.sourceDefinition, sourceDefinition);
  assert.throws(() => service.addWord(learningWord({ id: 'another-id', definition: 'A different learner paraphrase of the same meaning.' }), notebook), /meaning.*already/i);
  const banks = service.addWords([
    { word: 'bank', partOfSpeech: 'noun', definition: 'A place used by people.', sourceDefinition: 'A financial institution that accepts deposits and makes loans.' },
    { word: 'bank', partOfSpeech: 'noun', definition: 'A place used by people.', sourceDefinition: 'Land beside a river or stream.' }
  ], notebook);
  assert.notEqual(banks[0].id, banks[1].id); assert.notEqual(banks[0].senseId, banks[1].senseId);
});
test('reviewed learner explanations update metadata without replacing identity, SRS, counters, samples or image cache', () => {
  const service = makeService(), original = learningWord(); original.imageScenes = sceneRecord(original);
  const saved = service.addWord(original, notebook);
  const candidate = { ...saved, definition: learnerDefinition, example, usageNote: 'Use it for an explanation that seems believable.', explanationSource: 'Reviewed Gemini suggestion', explanationVersion: 1 };
  assert.deepEqual(applyReviewedExplanations(service, [{ original: saved, candidate, selected: true }]), { applied: 1, skipped: 0 });
  const updated = service.getWords().find(w => w.id === saved.id);
  assert.equal(updated.definition, learnerDefinition); assert.equal(updated.sourceDefinition, sourceDefinition);
  for (const k of ['id', 'senseId', 'srs', 'practiceStats', 'mastery', 'mistakes', 'productiveSamples', 'lastReviewedAt', 'nextReviewDate', 'box', 'imageScenes']) assert.deepEqual(updated[k], saved[k], k);
  const protectedUpdate = service.updateWord(saved.id, { id: 'replacement', practiceStats: { attempts: 0 }, srs: { repetitions: 0 }, definition: learnerDefinition, sourceDefinition });
  assert.equal(protectedUpdate.id, saved.id); assert.deepEqual(protectedUpdate.practiceStats, saved.practiceStats); assert.deepEqual(protectedUpdate.srs, saved.srs);
});
test('typed image scene records survive updates and restart while malformed cache shapes are discarded', () => {
  const storage = new MemoryStorage(), service = makeService(storage), saved = service.addWord(learningWord(), notebook), record = sceneRecord(saved);
  const updated = service.updateWord(saved.id, { imageScenes: { ...record, ignored: 'not persisted' } });
  assert.deepEqual(updated.imageScenes, record); assert.deepEqual(imageSceneRecordFor(updated, { storage }), record); assert.deepEqual(makeService(storage).getWords()[0].imageScenes, record);
  for (const imageScenes of ['invalid', [], { ...record, version: 99 }, { ...record, generatorVersion: '' }, { ...record, source: 'untrusted' }, { ...record, scenes: [null, 42, ''] }]) {
    assert.equal(service.updateWord(saved.id, { imageScenes }).imageScenes, undefined); assert.equal(makeService(storage).getWords()[0].imageScenes, undefined);
  }
  assert.equal(imageSceneRecordFor(service.updateWord(saved.id, { imageScenes: { ...record, fingerprint: 'another sense' } }), { storage }), null);
});
test('semantic edits clear image scenes and feedback while learner wording with the same source keeps both', () => {
  const service = makeService(), original = learningWord();
  original.imageScenes = sceneRecord(original);
  original.imageFeedback = { goodUrls: ['https://example.test/good.jpg'], rejectedUrls: ['https://example.test/wrong.jpg'], preferredConcepts: ['person balancing stones'], senseFingerprint: imageSenseFingerprint(original) };
  original.imageRejectedUrls = ['https://example.test/legacy.jpg']; original.imageUrl = 'https://example.test/current.jpg';
  const saved = service.addWord(original, notebook), explained = service.updateWord(saved.id, { definition: learnerDefinition, sourceDefinition });
  assert.deepEqual(explained.imageScenes, saved.imageScenes); assert.deepEqual(explained.imageFeedback, saved.imageFeedback);
  const edited = service.updateWord(saved.id, { definition: 'Certain to be false rather than believable.' });
  assert.equal(edited.sourceDefinition, edited.definition);
  for (const k of ['imageScenes', 'imageFeedback', 'imageRejectedUrls']) assert.equal(edited[k], undefined, k);
  assert.equal(edited.imageUrl, ''); assert.deepEqual(edited.practiceStats, saved.practiceStats);
});
test('Drive backup restores typed scenes, source identities and learning history on a fresh install', async () => {
  const drive = new MeaningDrive(), service = new DriveSyncService(new MemoryStorage(), drive.fetch);
  const original = learningWord({ definition: learnerDefinition }); original.imageScenes = sceneRecord(original);
  const saved = service.addWord(original, notebook); authorize(service); await service.syncGoogleDrive();
  const payload = drive.payloadByName('Dictionary May 2026.json');
  assert.deepEqual(payload.words[0].imageScenes, saved.imageScenes); assert.equal(typeof payload.words[0].imageScenes, 'object');
  const restored = new DriveSyncService(new MemoryStorage(), drive.fetch); authorize(restored); await restored.syncGoogleDrive();
  const word = restored.getWords().find(x => x.id === saved.id);
  for (const k of ['id', 'senseId', 'sourceDefinition', 'definition', 'imageScenes', 'practiceStats', 'srs', 'productiveSamples']) assert.deepEqual(word[k], saved[k], k);
  assert.deepEqual(imageSceneRecordFor(word, { storage: null }), saved.imageScenes);
});
test('merging duplicate meanings preserves counters and history with a conservative schedule and latest recall', () => {
  const service = makeService(), records = duplicatePair(service), merged = service.mergeWordMeanings(records.map(w => w.id));
  assert.equal(merged.id, 'meaning-one'); assert.equal(service.getWords().length, 1);
  const ps = merged.practiceStats;
  assert.deepEqual([ps.attempts, ps.recalled, ps.missed, ps.successfulRecallDays, ps.lastUnaidedRecallAt, ps.lastAnsweredAt, ps.lastAnswerCorrect, ps.consecutiveMisses, ps.byMode.spelling.attempts, ps.byMode.spelling.selections, ps.recentResults.length],
    [11, 8, 3, 3, '2026-05-12T09:00:00.000Z', '2026-05-12T09:00:00.000Z', true, 0, 7, 9, 2]);
  assert.equal(merged.srs.lastRating, 'good'); assert.equal(merged.nextReviewDate, '2026-05-16T09:00:00.000Z'); assert.equal(merged.box, 2);
  assert.equal(merged.mistakes.incorrectAttempts, 3); assert.equal(merged.mistakes.consecutiveFailures, 0);
  assert.deepEqual(merged.mistakes.byExercise, { spelling: 2, choose: 1 }); assert.deepEqual(merged.mistakes.confusions, { other: 3 });
  assert.equal(merged.productiveSamples.length, 2);
  assert.deepEqual(new Set(merged.sourceDefinitions), new Set(records.map(w => w.sourceDefinition)));
  assert.deepEqual(service.getTombstones().map(x => x.id), ['meaning-two']);
});
test('merging never combines finance and river senses, different months, or different grammatical families', () => {
  const service = makeService();
  const finance = service.addWord({ word: 'bank', partOfSpeech: 'noun', definition: 'A financial institution that accepts deposits.' }, notebook);
  const river = service.addWord({ word: 'bank', partOfSpeech: 'noun', definition: 'Land beside a river or stream.' }, notebook);
  assert.throws(() => service.mergeWordMeanings([finance.id, river.id]), /near-identical/);
  const otherMonth = service.addWord({ ...finance, id: 'other-month', monthYear: 'June 2026' }, 'June 2026 Vocabulary');
  assert.throws(() => service.mergeWordMeanings([finance.id, otherMonth.id]), /this month/);
  const verb = service.addWord({ word: 'bank', partOfSpeech: 'verb', definition: finance.definition }, notebook);
  assert.throws(() => service.mergeWordMeanings([finance.id, verb.id]), /near-identical/);
  assert.equal(service.getWords().length, 4); assert.deepEqual(service.getTombstones(), []);
});
test('merge tombstones survive stale device sync and stale duplicate remote files without resurrecting removed meanings', async () => {
  const drive = new MeaningDrive(), first = new DriveSyncService(new MemoryStorage(), drive.fetch), records = duplicatePair(first);
  authorize(first); await first.syncGoogleDrive();
  const stalePayload = structuredClone(drive.payloadByName('Dictionary May 2026.json'));
  const staleDevice = new DriveSyncService(new MemoryStorage(), drive.fetch); authorize(staleDevice); await staleDevice.syncGoogleDrive();
  const merged = first.mergeWordMeanings(records.map(w => w.id));
  await syncAll(first, staleDevice);
  assert.deepEqual(staleDevice.getWords().map(w => w.id), [merged.id]); assert.equal(staleDevice.getWords()[0].practiceStats.attempts, 11);
  const primary = [...drive.files.values()].find(f => f.metadata.name === 'Dictionary May 2026.json');
  drive.files.set('stale-month-copy', { metadata: { ...primary.metadata, id: 'stale-month-copy', modifiedTime: '2026-05-01T00:00:00.000Z' }, payload: stalePayload });
  const reinstalled = new DriveSyncService(new MemoryStorage(), drive.fetch); authorize(reinstalled); await reinstalled.syncGoogleDrive();
  assert.deepEqual(reinstalled.getWords().map(w => w.id), [merged.id]); assert.equal(reinstalled.getWords()[0].practiceStats.attempts, 11);
  assert.ok(reinstalled.getTombstones().some(x => x.id === 'meaning-two'));
});
test('a group spanning multiple model batches retains every original through save and unmerge', async () => {
  const senses = Array.from({ length: 65 }, (_, i) => ({ id: String(i), word: 'fixture', partOfSpeech: 'noun', definition: 'Fixture ' + String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26) + '.' }));
  const pairsSeen = new Set();
  const res = await consolidateEntrySenses({ word: 'fixture', senses }, { storage: null, scoreMeaningPairs(batch, pairs) { assert.ok(batch.length <= 24); for (const [a, b] of pairs) pairsSeen.add([batch[a].id, batch[b].id].sort().join(':')); return pairs.map(() => 0.99); } });
  assert.equal(pairsSeen.size, senses.length * (senses.length - 1) / 2); assert.equal(res.senses.length, 1); assert.equal(res.senses[0].groupedSenses.length, senses.length);
  const storage = new MemoryStorage(), saved = new DriveSyncService(storage).addWord(res.senses[0]), reloaded = new DriveSyncService(storage), [card] = reloaded.getWords();
  assert.equal(card.groupedSenses.length, senses.length); assert.equal(card.sourceDefinitions.length, senses.length);
  assert.deepEqual(new Set(reloaded.unmergeWordMeanings(saved.id).map(x => x.sourceDefinition)), new Set(senses.map(x => x.definition)));
});

test('merged meanings replay exact source pairs chronologically, including a new answer before sync', async t => {
  freezeClock(t);
  const p = makeService(), originals = addNovMeanings(p);
  answer(p, originals[0].id, 1); answer(p, originals[1].id, 2);
  const merged = p.mergeWordMeanings(originals.map(w => w.id));
  assert.deepEqual(reviewHistorySources(merged), originals.map(w => ({ wordId: w.id, senseId: sourceDefinitionFingerprint(w) })));
  answer(p, merged.id, 3);
  const events = await p.getReviewEvents(), beforeReplay = structuredClone(events);
  const wrongSense = { ...events[1], id: 'unrelated-sense', senseId: sourceDefinitionFingerprint({ ...originals[1], sourceDefinition: 'A different meaning.' }) };
  const current = p.getWords()[0], res = replay(current, [wrongSense, ...events.toReversed(), events[0]]);
  assert.equal(res.srs.cards.recall.reps, 3); assert.deepEqual(res.srs.cards.recall, expectedRecall(events));
  assert.deepEqual(events, beforeReplay, 'immutable observations keep original IDs and fingerprints');
  const preserved = replayWordFsrsHistory(current, events, {}, { preserveDue: true, sourceFingerprint: sourceDefinitionFingerprint(current) });
  assert.equal(preserved.nextReviewDate, current.nextReviewDate); assert.equal(preserved.srs.cards.recall.reps, 3);
});
test('Drive synchronization and reinstall preserve alias history and the reconstructed schedule', async t => {
  freezeClock(t);
  const backup = new Backup(), first = backup.attach(makeService()), originals = addNovMeanings(first);
  answer(first, originals[0].id, 1); answer(first, originals[1].id, 2); answer(first, first.mergeWordMeanings(originals.map(w => w.id)).id, 3);
  const originalEvents = await first.getReviewEvents(); await first.syncGoogleDrive();
  const scheduled = first.getWords()[0]; assert.deepEqual(scheduled.srs.cards.recall, expectedRecall(originalEvents));
  await first.syncGoogleDrive(); assert.deepEqual(first.getWords()[0].srs, scheduled.srs, 'repeated sync does not apply reviews twice');
  const restored = backup.attach(makeService()); await restored.syncGoogleDrive();
  assert.equal(restored.getWords().length, 1); assert.deepEqual(restored.getWords()[0].srs.cards, scheduled.srs.cards);
  assert.equal(restored.getWords()[0].nextReviewDate, scheduled.nextReviewDate);
  assert.deepEqual(reviewHistorySources(restored.getWords()[0]), reviewHistorySources(scheduled));
  assert.deepEqual(await restored.getReviewEvents(), originalEvents);
});
test('independent merges into the same survivor union aliases on sync', async t => {
  const { first, second, originals } = await syncPair(t, 3, true);
  first.mergeWordMeanings([originals[0].id, originals[1].id]); second.mergeWordMeanings([originals[0].id, originals[2].id]);
  await syncAll(first, second, first);
  for (const p of [first, second]) {
    assert.deepEqual(p.getWords().map(w => w.id), [originals[0].id]); assert.equal(reviewHistorySources(p.getWords()[0]).length, 3);
    assert.deepEqual(p.getWords()[0].srs.cards.recall, expectedRecall(await p.getReviewEvents()));
  }
});
test('repeated merges preserve earlier aliases and meaning edits invalidate them', async t => {
  freezeClock(t);
  const p = makeService(), originals = addNovMeanings(p, 3); originals.forEach((w, i) => answer(p, w.id, i + 1));
  const merged = p.mergeWordMeanings([p.mergeWordMeanings([originals[0].id, originals[1].id]).id, originals[2].id]);
  assert.equal(reviewHistorySources(merged).length, 3); assert.equal(replay(merged, await p.getReviewEvents()).srs.cards.recall.reps, 3);
  const edited = p.updateWord(merged.id, { definition: 'Very unlikely to be correct or true.' });
  assert.equal(edited.reviewHistoryAliases, undefined); assert.equal(edited.reviewHistoryIdentity, undefined);
  assert.equal(reviewHistorySources(edited).length, 1);
  assert.equal(replay(edited, await p.getReviewEvents()), edited, 'old meaning evidence is ineligible after editing');
  for (const patch of [{ id: 'another-card' }, { monthYear: 'December 2026' }, { courseId: 'another-course' }]) assert.equal(reviewHistorySources({ ...merged, ...patch }).length, 1, 'alias metadata is bound to its original card context');
});
test('overlapping offline merges with different survivors converge without recounting shared snapshots', async t => {
  const { first, second, originals } = await syncPair(t, 3, true);
  first.mergeWordMeanings([originals[0].id, originals[1].id]); stampMerge(first, '2026-11-12T12:00:01.000Z');
  second.mergeWordMeanings([originals[1].id, originals[2].id]); stampMerge(second, '2026-11-12T12:00:02.000Z');
  await syncAll(first, second, first, second);
  for (const p of [first, second]) {
    assert.deepEqual(p.getWords().map(w => w.id), [originals[0].id]); assert.equal(reviewHistorySources(p.getWords()[0]).length, 3);
    assert.equal(p.getWords()[0].practiceStats.attempts, 2, 'overlapping legacy snapshots are retained once, not summed');
    assert.deepEqual(p.getWords()[0].srs.cards.recall, expectedRecall(await p.getReviewEvents()));
  }
});
test('reciprocal merge tombstones converge at equal timestamps without deleting both survivors', async t => {
  const { first, second, originals } = await syncPair(t, 2, true);
  first.mergeWordMeanings(originals.map(w => w.id));
  const other = second.getWords(); other[1].practiceStats.attempts = 5; second.saveWords(other);
  assert.equal(second.mergeWordMeanings(originals.map(w => w.id)).id, originals[1].id);
  stampMerge(first, '2026-11-12T12:00:01.000Z'); stampMerge(second, '2026-11-12T12:00:01.000Z');
  await syncAll(first, second, first);
  assert.deepEqual(first.getWords().map(w => w.id), [originals[0].id]);
  assert.equal(reviewHistorySources(first.getWords()[0]).length, 2);
  assert.ok(!first.getTombstones().some(x => x.id === originals[0].id));
});
const deleteMerged = async (first, originals) => {
  const merged = first.mergeWordMeanings(originals.map(w => w.id));
  stampMerge(first, '2026-11-12T12:00:01.000Z'); await first.syncGoogleDrive();
  first.deleteWord(merged.id); stampMerge(first, '2026-11-12T12:00:02.000Z'); await first.syncGoogleDrive();
};
test('deleting a merged meaning prevents resurrection from a newer stale constituent', async t => {
  const { first, second: stale, originals } = await syncPair(t, 2, false);
  await deleteMerged(first, originals);
  const staleWords = stale.getWords(); staleWords[1].updatedAt = '2026-11-12T12:00:03.000Z'; stale.saveWords(staleWords);
  await syncAll(stale, first);
  assert.deepEqual(first.getWords(), []); assert.deepEqual(stale.getWords(), []);
});
test('a semantic edit after an offline merge cannot bridge its former alias group', async t => {
  const { first, second, originals } = await syncPair(t, 3, false);
  first.mergeWordMeanings([originals[0].id, originals[1].id]); stampMerge(first, '2026-11-12T12:00:01.000Z');
  second.updateWord(second.mergeWordMeanings([originals[1].id, originals[2].id]).id, { definition: 'Very unlikely to be correct or true.' });
  stampMerge(second, '2026-11-12T12:00:02.000Z');
  await syncAll(first, second, first);
  assert.deepEqual(first.getWords().map(w => w.id).sort(), [originals[0].id, originals[1].id]);
  assert.equal(reviewHistorySources(first.getWords().find(w => w.id === originals[0].id)).length, 2);
  assert.equal(reviewHistorySources(first.getWords().find(w => w.id === originals[1].id)).length, 1);
});
test('a newer stale merge redirect cannot erase the deleted group marker', async t => {
  const { first, second: stale, originals } = await syncPair(t, 2, false);
  await deleteMerged(first, originals);
  const staleWords = stale.getWords(); staleWords[1].practiceStats = { attempts: 5 }; stale.saveWords(staleWords);
  assert.equal(stale.mergeWordMeanings(originals.map(w => w.id)).id, originals[1].id);
  stampMerge(stale, '2026-11-12T12:00:03.000Z');
  await syncAll(stale, first, stale);
  assert.deepEqual(first.getWords(), []); assert.deepEqual(stale.getWords(), []);
  assert.ok(stale.getTombstones().some(x => x.deletedSources?.length === 2));
});
