import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SESSION_SIZE, buildDailySession, buildWeakWordsSession, practicePriorityScore, recommendedExerciseType, selectPracticeWords } from '../js/services/dailySession.js';
import { applyExerciseResultToWord } from '../js/services/exerciseResult.js';
import { applyModeSelectionToWord, normalizeWordPracticeStats } from '../js/services/wordSelection.js';

const NOW = new Date('2026-08-14T12:00:00.000Z');
const hasImmediateDuplicates = xs => xs.some((e, i) => i > 0 && e.wordId === xs[i - 1].wordId);
const makeWord = (i, overrides = {}) => ({ id: `w-${i}`, word: `word${i}`, definition: `definition ${i}`, createdAt: new Date(NOW.getTime() - i * 86400000).toISOString(), nextReviewDate: NOW.toISOString(), box: 1, ...overrides });
const answer = (w, correct, now, exerciseType = 'typed-recall') => applyExerciseResultToWord(w, {
  wordId: w.id, exerciseType: `daily-${exerciseType}`, correct,
  recallType: exerciseType === 'image-recognition' ? 'recognition' : 'free-recall',
  producedUnaided: correct && exerciseType === 'typed-recall', responseTimeMs: 2000, occurredAt: now.toISOString()
}).word;

test('Daily Session prioritizes due/urgent backlog deterministically, respects FSRS recency, and balances weak words', () => {
  const scheduled = Array.from({ length: 20 }, (_, i) => makeWord(i, { nextReviewDate: i < 10 ? new Date(NOW.getTime() - i * 60000).toISOString() : new Date(NOW.getTime() + 86400000).toISOString() }));
  const s1 = buildDailySession(scheduled, { now: NOW });
  assert.equal(s1.exercises.length, 10);
  assert.deepEqual(new Set(s1.exercises.map(e => e.wordId)), new Set(scheduled.slice(0, 10).map(w => w.id)));

  const backlog = Array.from({ length: 107 }, (_, i) => makeWord(i, { nextReviewDate: new Date(NOW.getTime() - i * 86400000).toISOString() }));
  const sb = buildDailySession(backlog, { now: NOW });
  assert.deepEqual([sb.exercises.map(e => e.wordId), buildDailySession([...backlog].reverse(), { now: NOW }).exercises, sb.exercises.length, sb.dueWordCount],
    [backlog.slice(-20).reverse().map(w => w.id), sb.exercises, 20, 107]);

  const recent = Array.from({ length: 20 }, (_, i) => answer(makeWord(i), true, NOW));
  const due = makeWord(100, { nextReviewDate: new Date(+NOW - 3 * 86400000).toISOString() });
  const sr = buildDailySession([...recent, due], { now: NOW });
  assert.deepEqual([sr.exercises.map(e => e.wordId), sr.dueWordCount], [[due.id], 1]);

  const withWeak = Array.from({ length: 16 }, (_, i) => makeWord(i, i < 5 ? { mistakes: { incorrectAttempts: i + 1, consecutiveFailures: 1, recentFailures: [NOW.toISOString()] } } : {}));
  const sw = buildDailySession(withWeak, { now: NOW, targetSize: 12 });
  assert.ok(sw.composition.weak >= 2 && sw.composition.weak < sw.exercises.length);
  assert.ok(buildWeakWordsSession(withWeak, { now: NOW, targetSize: 8 }).exercises.length > 0);
});

test('exercise mixing, image-independence of selection, small libraries, deduplication, and mastery progression', () => {
  const three = Array.from({ length: 3 }, (_, i) => makeWord(i));
  const s3 = buildDailySession(three, { now: NOW, targetSize: 6 });
  assert.deepEqual([s3.exercises.length, new Set(s3.exercises.map(e => e.wordId)).size, hasImmediateDuplicates(s3.exercises)], [3, 3, false]);

  const rich = Array.from({ length: 30 }, (_, i) => makeWord(i, { imageUrl: `https://example.com/word${i}.png`, example: `We carefully discussed word${i} during the morning meeting.`, mastery: { recognition: 1, recall: 1, context: 1, productive: 1 } }));
  const sm = buildDailySession(rich, { now: NOW }), types = new Set(sm.exercises.map(e => e.exerciseType));
  assert.deepEqual([DEFAULT_SESSION_SIZE, sm.exercises.length, new Set(sm.exercises.map(e => e.wordId)).size], [20, 20, 20]);
  for (const t of ['sentence-builder', 'context-cloze', 'listening-recall', 'use-it', 'typed-recall']) assert.ok(types.has(t));
  assert.ok(sm.exercises.filter(e => e.exerciseType === 'use-it').length <= 2);
  assert.ok(sm.exercises.every(e => !e.round));

  const mixed = Array.from({ length: 24 }, (_, i) => makeWord(i, { ...(i < 8 ? { mistakes: { incorrectAttempts: i + 1, consecutiveFailures: 1, recentFailures: [NOW.toISOString()] } } : {}), nextReviewDate: i >= 8 && i < 16 ? new Date(NOW.getTime() - i * 60000).toISOString() : new Date(NOW.getTime() + 86400000).toISOString() }));
  const noImg = buildDailySession(mixed, { now: NOW }), wImg = buildDailySession(mixed.map(w => ({ ...w, imageUrl: 'https://example.com/image.png' })), { now: NOW });
  assert.equal(noImg.exercises.length, 8);
  assert.deepEqual(new Set(noImg.exercises.map(e => e.wordId)), new Set(mixed.slice(8, 16).map(w => w.id)));
  assert.deepEqual(wImg.exercises.map(e => e.wordId), noImg.exercises.map(e => e.wordId));

  const twelve = Array.from({ length: 12 }, (_, i) => makeWord(i)), s12 = buildDailySession(twelve, { now: NOW });
  assert.deepEqual([s12.exercises.length, s12.exercises.filter(e => e.exerciseType === 'image-recognition').length], [12, 0]);
  const oneImg = buildDailySession(twelve.map(w => w.id === s12.exercises[0].wordId ? { ...w, imageUrl: 'https://example.com/one.png' } : w), { now: NOW });
  assert.deepEqual([oneImg.exercises.filter(e => e.exerciseType === 'image-recognition').length, oneImg.exercises.map(e => e.wordId)], [1, s12.exercises.map(e => e.wordId)]);

  for (const [size, len] of [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [10, 10], [20, 20], [30, 20]]) {
    const s = buildDailySession(Array.from({ length: size }, (_, i) => makeWord(i, { imageUrl: 'https://example.com/image.png' })), { now: NOW });
    assert.deepEqual([s.exercises.length, hasImmediateDuplicates(s.exercises), new Set(s.exercises.map(e => e.wordId)).size], [len, false, len]);
    if (size === 1) assert.equal(s.exercises[0].exerciseType, 'typed-recall');
  }

  const dedup = [
    makeWord(1, { word: 'bank', definition: 'A financial institution.', nextReviewDate: new Date(NOW.getTime() + 86400000).toISOString() }),
    makeWord(2, { word: 'bank', definition: 'Land beside a river.', mistakes: { incorrectAttempts: 4, consecutiveFailures: 2, recentFailures: [NOW.toISOString()] } }),
    makeWord(3, { word: 'steady', definition: 'Firmly fixed.', nextReviewDate: new Date(NOW.getTime() - 86400000).toISOString() }),
    makeWord(4, { word: 'easy', definition: 'Not difficult.', nextReviewDate: new Date(NOW.getTime() + 86400000).toISOString(), mastery: { recognition: 1, recall: 1, context: 1, productive: 1 } })
  ];
  assert.deepEqual(new Set(selectPracticeWords(dedup, { now: NOW, limit: 10 }).map(w => w.id)), new Set(['w-2', 'w-3']));
  assert.deepEqual(buildDailySession([], { now: NOW }).exercises, []);
  const one = buildDailySession([makeWord(1)], { now: NOW, targetSize: 14 });
  assert.deepEqual([one.exercises.length, one.estimatedMinutes], [1, 1]);

  assert.equal(recommendedExerciseType(makeWord(1)), 'definition-recognition');
  assert.ok(['context-cloze', 'use-it'].includes(recommendedExerciseType(makeWord(2, { mastery: { recognition: 1, recall: 0.8, context: 0, productive: 0, speaking: 0 } }))));
  assert.ok(['typed-recall', 'context-cloze', 'use-it'].includes(recommendedExerciseType(makeWord(3, { mastery: { recognition: 1, recall: 1, context: 1, productive: 0.8, speaking: 0 } }))));
});

test('consecutive sessions cover library, misses/recovery/recognition obey schedules, and previews/Weak Words behave cleanly', () => {
  let words = Array.from({ length: 27 }, (_, i) => makeWord(i, { imageUrl: 'image.png' }));
  const seen = new Set();
  for (const len of [20, 7]) {
    const s = buildDailySession(words, { now: NOW });
    assert.equal(s.exercises.length, len);
    for (const e of s.exercises) {
      assert.equal(seen.has(e.wordId), false); seen.add(e.wordId);
      words = words.map(w => w.id === e.wordId ? answer(applyModeSelectionToWord(w, { mode: 'practice', now: NOW }), true, NOW, e.exerciseType) : w);
    }
  }
  assert.deepEqual([seen.size, buildDailySession(words, { now: NOW }).exercises, buildDailySession(words, { now: NOW }).estimatedMinutes], [27, [], 0]);
  for (const w of words) { const st = normalizeWordPracticeStats(w); assert.deepEqual([st.attempts, st.byMode.practice.selections, st.byMode.practice.recalled], [1, 1, 1]); }

  let w1 = answer(makeWord(1), false, NOW); const retryAt = new Date(w1.nextReviewDate);
  assert.ok(retryAt > NOW);
  assert.deepEqual([buildDailySession([w1], { now: NOW }).exercises, buildDailySession([w1], { now: new Date(retryAt.getTime() - 1) }).exercises, buildDailySession([w1], { now: retryAt }).exercises.length, buildDailySession([w1], { now: retryAt }).composition.weak], [[], [], 1, 1]);
  w1 = answer(w1, true, retryAt); const recAt = new Date(w1.nextReviewDate);
  assert.deepEqual(buildDailySession([w1], { now: retryAt }).exercises, []);
  assert.ok(recAt.getTime() - retryAt.getTime() > retryAt.getTime() - NOW.getTime());
  const later = buildDailySession([w1], { now: recAt });
  assert.deepEqual([later.exercises.length, later.composition.weak], [1, 0]);
  w1 = answer(w1, true, recAt);
  assert.ok(new Date(w1.nextReviewDate) - recAt > recAt - retryAt);

  for (const et of ['typed-recall', 'image-recognition']) {
    const w = answer(makeWord(1), true, NOW, et);
    assert.deepEqual([buildDailySession([w], { now: NOW }).exercises, buildDailySession([w], { now: new Date(w.nextReviewDate) }).exercises.length], [[], 1]);
  }
  const imgWords = Array.from({ length: 4 }, (_, i) => answer(makeWord(i, { imageUrl: 'https://example.com/image.png' }), true, NOW, 'image-recognition'));
  const imgNext = buildDailySession(imgWords, { now: new Date(imgWords[0].nextReviewDate) });
  assert.equal(imgNext.exercises.length, 4);
  assert.ok(imgNext.exercises.every(e => e.exerciseType !== 'image-recognition'));

  const recov = answer(makeWord(1, { mistakes: { incorrectAttempts: 1000, recentFailures: [new Date(NOW.getTime() - 60000).toISOString()] }, practiceStats: { attempts: 1001, recalled: 1, missed: 1000 } }), true, NOW);
  const fail = answer(makeWord(2), false, NOW);
  const bothAt = new Date(Math.max(Date.parse(recov.nextReviewDate), Date.parse(fail.nextReviewDate)));
  assert.ok(practicePriorityScore(fail, bothAt) > practicePriorityScore(recov, bothAt));
  assert.deepEqual(buildDailySession([recov, fail], { now: bothAt, targetSize: 1 }).exercises.map(e => e.wordId), [fail.id]);

  let rot = Array.from({ length: 30 }, (_, i) => makeWord(i));
  const r1 = buildDailySession(rot, { now: NOW, targetSize: 10 }), r1Ids = new Set(r1.exercises.map(e => e.wordId));
  rot = rot.map(w => r1Ids.has(w.id) ? applyModeSelectionToWord(w, { mode: 'practice', now: NOW }) : w);
  const r2 = buildDailySession(rot, { now: NOW, targetSize: 10 });
  assert.deepEqual([r2.exercises.length, r2.exercises.some(e => r1Ids.has(e.wordId)), rot.every(w => normalizeWordPracticeStats(w).attempts === 0)], [10, false, true]);

  const previewW = [makeWord(1, { word: 'bank', nextReviewDate: new Date(NOW.getTime() + 86400000).toISOString(), lastReviewedAt: NOW.toISOString(), srs: { repetitions: 5, lastRating: 'good' } }), makeWord(2, { word: 'bank' }), makeWord(3, { word: 'BANK' }), makeWord(4, { definition: '' })];
  const origP = structuredClone(previewW), pFirst = buildDailySession(previewW, { now: NOW });
  assert.deepEqual([pFirst.exercises.length, ['w-2', 'w-3'].includes(pFirst.exercises[0].wordId), buildDailySession(previewW, { now: NOW }), previewW], [1, true, pFirst, origP]);

  const resting = Array.from({ length: 4 }, (_, i) => answer(makeWord(i), true, NOW));
  assert.deepEqual([buildDailySession(resting, { now: NOW }).exercises, selectPracticeWords(resting, { now: NOW }).length, selectPracticeWords(resting, { now: NOW, includeResting: true }).length], [[], 0, 4]);

  const wFail = answer(makeWord(1), false, NOW);
  const wRec = answer(makeWord(2, { mistakes: { incorrectAttempts: 200, consecutiveFailures: 4, recentFailures: [new Date(+NOW - 3600000).toISOString()], confusions: { old: 10 } } }), true, NOW);
  const dup = { ...wFail, id: 'other-meaning', definition: 'A second meaning.' }, wRetry = new Date(wFail.nextReviewDate);
  const ws = buildWeakWordsSession([wFail, dup, wRec], { now: wRetry, targetSize: 20 });
  assert.deepEqual([buildWeakWordsSession([wFail, wRec], { now: NOW }).exercises, ws.exercises.length, [wFail.id, dup.id].includes(ws.exercises[0].wordId), ws.composition.weak, buildWeakWordsSession([wRec], { now: new Date(wRec.nextReviewDate) }).exercises], [[], 1, true, 1, []]);

  const tinyFail = answer(makeWord(1, { imageUrl: 'image.png' }), false, NOW);
  for (const list of [[tinyFail], [tinyFail, { ...tinyFail, id: 'second-sense', definition: 'Another meaning.' }]]) {
    const s = buildWeakWordsSession(list, { now: new Date(tinyFail.nextReviewDate) });
    assert.deepEqual([s.exercises.length, s.exercises[0].exerciseType], [1, 'typed-recall']);
  }
});
