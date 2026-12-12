import test from 'node:test';
import assert from 'node:assert/strict';
import { applyExerciseResultToWord } from '../js/services/exerciseResult.js';
import { getActivePracticeWords, normalizeWordPracticeStats, recordModeWordSelections, selectModeWords } from '../js/services/wordSelection.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';

const DAY_MS = 86_400_000;
const START = new Date('2026-08-21T10:00:00.000Z');
const makeWord = (i, overrides = {}) => ({ id: `word-${i}`, word: `term${i}`, definition: `definition ${i}`, createdAt: '2026-07-01T00:00:00.000Z', nextReviewDate: START.toISOString(), ...overrides });
const createPersistence = initial => { let words = structuredClone(initial); return { getWords: () => structuredClone(words), saveWords: next => { words = structuredClone(next); } }; };

test('per-word answer statistics, legacy SRS/review defaults, Practice mode sharing, and separate selection counts', () => {
  let target = makeWord(1);
  target = applyExerciseResultToWord(target, { wordId: target.id, exerciseType: 'flashcards', correct: true, recallType: 'recognition', occurredAt: START.toISOString() }).word;
  target = applyExerciseResultToWord(target, { wordId: target.id, exerciseType: 'visual-match', correct: false, recallType: 'recognition', occurredAt: new Date(START.getTime() + DAY_MS).toISOString() }).word;
  target = applyExerciseResultToWord(target, { wordId: target.id, exerciseType: 'use-it', correct: true, recallType: 'productive', occurredAt: new Date(START.getTime() + 2 * DAY_MS).toISOString() }).word;
  const stats = normalizeWordPracticeStats(target);
  assert.deepEqual([stats.attempts, stats.recalled, stats.missed, stats.consecutiveCorrect, stats.lastAnswerCorrect, stats.byMode.flashcards.recalled, stats.byMode['visual-match'].missed, stats.byMode['use-it'].attempts], [3, 2, 1, 1, true, 1, 1, 1]);

  const legacy = normalizeWordPracticeStats(makeWord(1, { srs: { repetitions: 7 }, mistakes: { incorrectAttempts: 3 } }));
  assert.deepEqual([legacy.attempts, legacy.recalled, legacy.missed], [7, 4, 3]);

  const legacyEv = normalizeWordPracticeStats(makeWord(1, { lastReviewedAt: START.toISOString(), srs: { repetitions: 4, lastRating: 'good' } }));
  assert.deepEqual([legacyEv.lastAnsweredAt, legacyEv.lastAnswerCorrect], [START.toISOString(), true]);

  let pw = makeWord(1);
  pw = applyExerciseResultToWord(pw, { wordId: pw.id, exerciseType: 'daily-typed-recall', correct: false, recallType: 'free-recall', occurredAt: START.toISOString() }).word;
  pw = applyExerciseResultToWord(pw, { wordId: pw.id, exerciseType: 'daily-image-recognition', correct: true, recallType: 'recognition', occurredAt: new Date(START.getTime() + DAY_MS).toISOString() }).word;
  const ps = normalizeWordPracticeStats(pw).byMode.practice;
  assert.deepEqual([ps.attempts, ps.missed, ps.recalled], [2, 1, 1]);

  const selWords = [makeWord(1), makeWord(2), makeWord(3)], p = createPersistence(selWords);
  recordModeWordSelections(p, selWords.slice(0, 2), { mode: 'match-sprint', now: START });
  const stored = p.getWords();
  assert.deepEqual([normalizeWordPracticeStats(stored[0]).byMode['match-sprint'].selections, normalizeWordPracticeStats(stored[0]).attempts, normalizeWordPracticeStats(stored[2]).selections], [1, 0, 0]);
});

test('rotation, bounded hard-word focus share, priority queues, cooldowns, and English month scope', async () => {
  let words = Array.from({ length: 24 }, (_, i) => makeWord(i));
  const dailySets = [];
  for (let day = 0; day < 3; day += 1) {
    const now = new Date(START.getTime() + day * DAY_MS);
    const sel = selectModeWords(words, { mode: 'flashcards', limit: 6, now });
    dailySets.push(new Set(sel.map(w => w.id)));
    const p = createPersistence(words); recordModeWordSelections(p, sel, { mode: 'flashcards', now });
    words = p.getWords().map(w => dailySets[day].has(w.id) ? applyExerciseResultToWord(w, { wordId: w.id, exerciseType: 'flashcards', correct: true, recallType: 'recognition', learnerRating: 'good', occurredAt: now.toISOString() }).word : w);
  }
  const union = new Set(dailySets.flatMap(s => [...s]));
  assert.equal(dailySets.every(s => s.size === 6), true);
  assert.ok(union.size >= 17, `expected broad rotation, received ${union.size} unique words`);
  assert.equal([...dailySets[0]].filter(id => dailySets[1].has(id)).length, 0);

  let hardMix = Array.from({ length: 24 }, (_, i) => makeWord(i, i < 6
    ? { mistakes: { incorrectAttempts: 8, consecutiveFailures: 2, recentFailures: [START.toISOString()] }, practiceStats: { attempts: 10, recalled: 2, missed: 8, consecutiveMisses: 2, lastAnswerCorrect: false, lastMissedAt: START.toISOString() } }
    : { nextReviewDate: new Date(+START + 3 * DAY_MS).toISOString(), srs: { version: 3 }, practiceStats: { version: 2, attempts: 1, recalled: 1, successfulRecallDays: 1, lastAnswerCorrect: true, lastAnsweredAt: new Date(+START - DAY_MS).toISOString() } }));
  const hardIds = new Set(hardMix.slice(0, 6).map(w => w.id));
  const f1 = selectModeWords(hardMix, { mode: 'visual-match', limit: 10, now: START }), f1Hard = f1.filter(w => hardIds.has(w.id));
  assert.equal(f1Hard.length, 3);
  const p2 = createPersistence(hardMix); recordModeWordSelections(p2, f1, { mode: 'visual-match', now: START });
  const f2Hard = selectModeWords(p2.getWords(), { mode: 'visual-match', limit: 10, now: new Date(START.getTime() + DAY_MS) }).filter(w => hardIds.has(w.id));
  assert.deepEqual([f2Hard.length, f2Hard.some(w => f1Hard.some(x => x.id === w.id))], [3, false]);


  const thirty = Array.from({ length: 30 }, (_, i) => makeWord(i)), prioOpts = { now: START, order: 'priority', limit: 10, priorityScore: w => Number(w.id.split('-')[1]) };
  const expPrio = thirty.slice(20).reverse().map(w => w.id);
  assert.deepEqual([selectModeWords(thirty, prioOpts).map(w => w.id), selectModeWords([...thirty].reverse(), prioOpts).map(w => w.id)], [expPrio, expPrio]);

  const due = makeWord('due'), early = makeWord('early', { nextReviewDate: new Date(+START + DAY_MS).toISOString(), srs: { version: 3 }, practiceStats: { version: 2, attempts: 1, recalled: 1, successfulRecallDays: 1, lastAnswerCorrect: true, lastAnsweredAt: new Date(+START - DAY_MS).toISOString() } });
  assert.deepEqual(selectModeWords([early, due], { now: START, order: 'priority', limit: 2, priorityScore: w => w.id === early.id ? 1000 : 0 }).map(w => w.id), [due.id, early.id]);

  const trained = makeWord('known', { box: 4, nextReviewDate: new Date(+START + 8 * DAY_MS).toISOString(), practiceStats: { version: 2, attempts: 8, recalled: 8, successfulRecallDays: 5, unaidedRecalled: 8, lastUnaidedRecallAt: new Date(+START - DAY_MS).toISOString(), lastAnsweredAt: new Date(+START - DAY_MS).toISOString(), lastAnswerCorrect: true }, srs: { version: 3, stabilityDays: 8, repetitions: 8 } });
  const failed = applyExerciseResultToWord(makeWord('failed'), { wordId: 'word-failed', exerciseType: 'daily-typed-recall', correct: false, recallType: 'free-recall', occurredAt: START.toISOString() }).word;
  for (const mode of ['practice', 'flashcards', 'visual-match', 'match-sprint', 'context', 'use-it', 'speaking']) {
    assert.deepEqual(selectModeWords([trained, failed], { mode, now: START }), []);
    assert.deepEqual(selectModeWords([trained, failed], { mode, now: new Date(failed.nextReviewDate) }).map(i => i.id), [failed.id]);
    assert.equal(selectModeWords([trained], { mode, now: new Date(trained.nextReviewDate) }).length, 1);
  }
  const stale = { ...trained, nextReviewDate: START.toISOString(), practiceStats: { ...trained.practiceStats, lastAnsweredAt: START.toISOString(), lastUnaidedRecallAt: START.toISOString() } };
  assert.deepEqual([selectModeWords([stale], { now: START }), selectModeWords([stale], { now: new Date(+START + DAY_MS) }).length], [[], 1]);

  const persistence = new DriveSyncService(new MemoryStorage());
  persistence.saveWords([
    makeWord('aug', { notebook: 'August 2026 Vocabulary', monthYear: 'August 2026', courseId: 'english' }),
    makeWord('sep', { notebook: 'September 2026 Vocabulary', monthYear: 'September 2026', courseId: 'english' }),
    makeWord('unsupported', { notebook: 'August 2026 Vocabulary', monthYear: 'August 2026', courseId: 'removed-course' }),
    makeWord('invalid', { notebook: 'August 2026 Vocabulary', monthYear: 'August 2026', definition: '' })
  ]);
  persistence.updateSettings({ activeNotebook: 'August 2026 Vocabulary' });
  assert.deepEqual(getActivePracticeWords(persistence).map(w => w.id), ['word-aug']);
  persistence.updateSettings({ activeNotebook: 'September 2026 Vocabulary' });
  assert.deepEqual(getActivePracticeWords(persistence).map(w => w.id), ['word-sep']);
  persistence.updateSettings({ activeNotebook: 'July 2026 Vocabulary' });
  assert.deepEqual(getActivePracticeWords(persistence), []);
  assert.throws(() => persistence.setActiveCourseId('removed-course'), /Unknown course/);
  assert.deepEqual([persistence.getActiveCourseId(), getActivePracticeWords(persistence)], ['english', []]);
});
