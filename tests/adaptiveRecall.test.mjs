import test from 'node:test';
import assert from 'node:assert/strict';
import { applyExerciseResultToWord, recordExerciseResult } from '../js/services/exerciseResult.js';
import { ensureDailyStudyPlan, evaluateDailyStudyPlan, getScheduledPracticeWords, normalizeWordPracticeStats, selectModeWords } from '../js/services/wordSelection.js';
import { DriveSyncService, MemoryStorage, mergeDriveSettings } from '../js/services/driveSync.js';
import { buildDailySession, buildScheduledPracticeSession, practiceSessionSize, selectPracticeWords } from '../js/services/dailySession.js';
import { DAILY_EVALUATION_HOUR, getNextStudyDayStart, getStudyDayStart, localDateKey, studyDayKey } from '../js/utils/dates.js';
import { DAY_MS, migrateSrsState } from '../js/services/srsEngine.js';
import { buildSmartReminderPlan, buildStreakMaintenancePlan, cancelDailyReminder, getPracticeReadiness, scheduleDailyReminder } from '../js/services/reminderService.js';
import { currentStudyStats, streakFromActivity } from '../js/services/studyActivity.js';
import { compareVersions, selectRelease, startAutomaticUpdateChecks } from '../js/services/appUpdates.js';

const NOW = new Date('2026-10-05T10:00:00Z');
const word = (id, overrides = {}) => ({ id, word: `term-${id}`, definition: `meaning-${id}`, box: 1, createdAt: new Date(NOW - DAY_MS).toISOString(), nextReviewDate: NOW.toISOString(), ...overrides });
const answer = (item, now, overrides = {}) => applyExerciseResultToWord(item, {
  wordId: item.id, exerciseType: 'daily-typed-recall', recallType: 'free-recall',
  correct: true, producedUnaided: true, hintsUsed: 0, responseTimeMs: 3000, occurredAt: now.toISOString(), ...overrides
}).word;

test('recall evidence separates recognition/assistance/unaided, protects lastUnaidedRecallAt, recovers old records, and handles unknown response times', () => {
  let item = answer(word('a'), NOW, { recallType: 'recognition', producedUnaided: false });
  item = answer(item, NOW, { hintsUsed: 1 });
  item = answer(item, NOW);
  item = answer(item, NOW, { responseTimeMs: 9000 });
  let stats = normalizeWordPracticeStats(item);
  assert.deepEqual([stats.recalled, stats.recognitionCorrect, stats.assistedCorrect, stats.unaidedRecalled, stats.successfulRecallDays, stats.recallAttempts, stats.recallTimeTotalMs / stats.timedRecallCount, stats.hintsUsed], [4, 1, 1, 2, 1, 3, 6000, 1]);
  assert.ok(stats.recentResults.every(r => !('learnerResponse' in r)));
  assert.equal(normalizeWordPracticeStats(answer(item, new Date(+NOW + DAY_MS))).successfulRecallDays, 2);

  let u = answer(word('a'), NOW);
  const recalledAt = u.practiceStats.lastUnaidedRecallAt;
  for (const [offset, overrides] of [[1, { correct: false }], [2, { recallType: 'recognition' }], [3, { hintsUsed: 1 }]]) {
    u = answer(u, new Date(+NOW + offset * 60000), overrides);
    assert.equal(u.practiceStats.lastUnaidedRecallAt, recalledAt);
  }
  const latest = structuredClone(u);
  u = answer(u, new Date(+NOW - DAY_MS));
  assert.deepEqual([u.practiceStats.lastUnaidedRecallAt, u.practiceStats.lastAnsweredAt, u.practiceStats.successfulRecallDays, u.practiceStats.attempts, u.nextReviewDate, u.lastExerciseResult],
    [recalledAt, latest.practiceStats.lastAnsweredAt, 1, latest.practiceStats.attempts + 1, latest.nextReviewDate, latest.lastExerciseResult]);
  u = answer(u, new Date(+NOW + DAY_MS));
  assert.deepEqual([u.practiceStats.lastUnaidedRecallAt, u.practiceStats.successfulRecallDays], [new Date(+NOW + DAY_MS).toISOString(), 2]);

  const occurredAt = NOW.toISOString();
  const res = { correct: true, producedUnaided: true, hintsUsed: 0, recallType: 'free-recall', occurredAt };
  assert.equal(normalizeWordPracticeStats(word('old', { lastExerciseResult: res })).lastUnaidedRecallAt, occurredAt);
  for (const ov of [{ recallType: 'recognition' }, { correct: false }, { hintsUsed: 1 }, { producedUnaided: false }]) {
    assert.equal(normalizeWordPracticeStats(word('old', { lastExerciseResult: { ...res, ...ov } })).lastUnaidedRecallAt, '');
  }
  assert.equal(normalizeWordPracticeStats(word('old', { lastReviewedAt: occurredAt, srs: { repetitions: 10, lastRating: 'good' } })).lastUnaidedRecallAt, '');
  assert.equal(normalizeWordPracticeStats(word('old', { practiceStats: { lastUnaidedRecallAt: 'invalid', recentResults: [{ correct: true, unaided: true, recallType: 'productive', occurredAt }] } })).lastUnaidedRecallAt, occurredAt);

  for (const responseTimeMs of [null, undefined, '']) {
    const it = answer(word('a'), NOW, { responseTimeMs });
    assert.deepEqual([it.lastExerciseResult.responseTimeMs, it.practiceStats.timedRecallCount, it.practiceStats.recallTimeTotalMs], [null, 0, 0]);
  }
});

test('FSRS interval growth, same-day cap, hint/recognition penalties, bounded history, and legacy strength preservation', () => {
  let same = word('a');
  for (let i = 0; i < 10; i++) same = answer(same, NOW);
  assert.deepEqual([same.practiceStats.successfulRecallDays, same.mastered, migrateSrsState(same, NOW).mastered], [1, false, false]);
  assert.ok(Date.parse(same.nextReviewDate) - NOW <= 3 * DAY_MS);

  let item = word('a'), intervals = [];
  for (let day = 0; day < 6; day++) {
    const now = day ? new Date(item.nextReviewDate) : NOW;
    item = answer(item, now);
    intervals.push((Date.parse(item.nextReviewDate) - now) / DAY_MS);
  }
  assert.equal(intervals[0], 10 / 1440);
  assert.ok(intervals[1] > intervals[0] && intervals[2] > intervals[1] && intervals[5] > intervals[2]);
  const failNow = new Date(item.nextReviewDate), failed = answer(item, failNow, { correct: false, producedUnaided: false });
  assert.ok(Date.parse(failed.nextReviewDate) - failNow <= 10 * 60000);
  assert.deepEqual([failed.practiceStats.successfulRecallDays, failed.practiceStats.missed, failed.mastered], [5, 1, false]);

  const trained = word('a', { practiceStats: { version: 2, successfulRecallDays: 5, unaidedRecalled: 5 }, srs: { version: 3, stabilityDays: 8, repetitions: 5 } });
  const ind = answer(trained, NOW), ast = answer(trained, NOW, { hintsUsed: 1 }), rec = answer(trained, NOW, { recallType: 'recognition', producedUnaided: false });
  assert.ok(Date.parse(ind.nextReviewDate) > Date.parse(ast.nextReviewDate) && Date.parse(ind.nextReviewDate) > Date.parse(rec.nextReviewDate) && Date.parse(rec.nextReviewDate) - NOW <= DAY_MS);

  let bounded = word('a', { practiceStats: { version: 1, attempts: 5, recalled: 3, missed: 2 } });
  for (let i = 0; i < 25; i++) bounded = answer(bounded, new Date(+NOW + i * DAY_MS), { correct: i % 3 !== 0 });
  assert.deepEqual([bounded.practiceStats.recentResults.length, bounded.practiceStats.attempts, bounded.practiceStats.recalled + bounded.practiceStats.missed, bounded.practiceStats.legacySuccessfulReviews], [20, 30, 30, 3]);

  const oldSrs = answer(word('old', { box: 4, srs: { version: 2, stabilityDays: 14, repetitions: 8, lapses: 2 }, practiceStats: { version: 1, attempts: 8, recalled: 6, missed: 2 } }), NOW);
  assert.deepEqual([oldSrs.practiceStats.legacySuccessfulReviews, oldSrs.practiceStats.successfulRecallDays], [6, 1]);
  assert.ok(Date.parse(oldSrs.nextReviewDate) - NOW > 14 * DAY_MS);

  const oldBox = answer(word('legacy', { box: 4, lastReviewedAt: new Date(+NOW - 14 * DAY_MS).toISOString() }), NOW);
  assert.deepEqual([oldBox.practiceStats.attempts, oldBox.practiceStats.legacySuccessfulReviews, oldBox.practiceStats.successfulRecallDays], [4, 3, 1]);
});

test('daily sessions honor FSRS due dates, batch/goal limits, English month scope, and untouched future reviews', () => {
  const yesterday = new Date(+NOW - DAY_MS);
  const learning = answer(word('learning'), yesterday);
  learning.nextReviewDate = new Date(+NOW + 3 * DAY_MS).toISOString();
  const recent = answer(word('recent'), new Date(+NOW - 2 * 3600000));
  const mature = { ...learning, id: 'mature', word: 'mature', box: 5, mastered: true };
  const waitingMistake = answer(word('waiting'), NOW, { correct: false });
  const words = [word('due'), learning, recent, mature, waitingMistake], origWords = structuredClone(words);
  const sess = buildDailySession(words, { now: NOW });
  assert.deepEqual([sess.exercises.map(e => e.wordId), sess.composition.growth, sess.composition.due, buildDailySession(words, { now: NOW, targetSize: 1 }).exercises.map(i => i.wordId), words],
    [['due', 'recent'], 1, 1, ['due'], origWords]);

  assert.deepEqual([practiceSessionSize(), practiceSessionSize({ practiceSessionSize: 100 }), practiceSessionSize({ practiceSessionSize: -1 })], [20, 50, 5]);
  const seventy = Array.from({ length: 70 }, (_, i) => word(String(i)));
  const s40 = buildDailySession(seventy, { now: NOW, targetSize: practiceSessionSize({ practiceSessionSize: 40 }) });
  assert.deepEqual([s40.exercises.length, new Set(s40.exercises.map(i => i.wordId)).size, buildDailySession(seventy.slice(0, 3), { now: NOW }).exercises.length], [40, 40, 3]);

  const persistence = new DriveSyncService(new MemoryStorage());
  persistence.saveWords([word('old', { courseId: 'english', monthYear: 'September 2026' }), word('new', { courseId: 'english', monthYear: 'October 2026' }), word('unsupported', { courseId: 'removed-course', monthYear: 'September 2026' })]);
  persistence.updateSettings({ activeNotebook: 'October 2026 Vocabulary', practiceSessionSize: 40, practiceAllMonths: true });
  assert.deepEqual(getScheduledPracticeWords(persistence).map(i => i.id), ['new']);
  persistence.refreshNotebooks(); persistence.setActiveNotebook('September 2026 Vocabulary');
  assert.deepEqual(getScheduledPracticeWords(persistence).map(i => i.id), ['old']);
  persistence.updateSettings({ activeNotebook: 'July 2026 Vocabulary' });
  assert.deepEqual(getScheduledPracticeWords(persistence), []);
  assert.throws(() => persistence.setActiveCourseId('removed-course'), /Unknown course/);
  assert.deepEqual([persistence.getActiveNotebook(), persistence.getSettings().practiceSessionSize, persistence.getWords().length], ['July 2026 Vocabulary', 40, 2]);

  const backlog = Array.from({ length: 107 }, (_, i) => word(String(i)));
  const settings = { dailyGoal: 20, practiceSessionSize: 50, reviewsToday: 7, reviewsDate: localDateKey(NOW) };
  const origB = structuredClone({ backlog, settings });
  const done = { ...settings, reviewsToday: 20 }, extra = buildScheduledPracticeSession(backlog, done, { now: NOW });
  const tomorrow = buildScheduledPracticeSession(backlog, done, { now: new Date(+NOW + DAY_MS) });
  assert.deepEqual([
    buildScheduledPracticeSession(backlog, {}, { now: NOW }).wordCount, buildScheduledPracticeSession(backlog, settings, { now: NOW }).wordCount,
    buildScheduledPracticeSession(backlog, { ...settings, practiceSessionSize: 5 }, { now: NOW }).wordCount,
    extra.dailyGoalComplete, extra.wordCount, extra.exercises.length,
    buildScheduledPracticeSession(backlog, { ...done, reviewsToday: 107 }, { now: NOW }).wordCount,
    tomorrow.wordCount, tomorrow.dailyGoalComplete, { backlog, settings }
  ], [20, 50, 5, true, 50, 50, 50, 50, false, origB]);

  const resting = Array.from({ length: 6 }, (_, i) => answer(word(String(i)), NOW));
  const doneEmpty = buildScheduledPracticeSession(resting, { dailyGoal: 5, practiceSessionSize: 20, reviewsToday: 20, reviewsDate: localDateKey(NOW) }, { now: NOW });
  assert.deepEqual([doneEmpty.dailyGoalComplete, doneEmpty.wordCount, doneEmpty.estimatedMinutes], [true, 0, 0]);

  const nextReview = new Date(+NOW + DAY_MS), imported = word('future', { nextReviewDate: nextReview.toISOString() }), fresh = word('fresh', { createdAt: NOW.toISOString() });
  const r0 = getPracticeReadiness([imported], NOW);
  assert.deepEqual([buildScheduledPracticeSession([imported], {}, { now: NOW }).wordCount, selectModeWords([imported], { now: NOW }), r0.readyNowCount, r0.nextReadyAt,
    buildScheduledPracticeSession([imported], {}, { now: nextReview }).wordCount, selectModeWords([imported], { now: nextReview }).length, getPracticeReadiness([imported], nextReview).readyNowCount,
    buildScheduledPracticeSession([fresh], {}, { now: NOW }).wordCount, selectModeWords([fresh], { now: NOW }).length, getPracticeReadiness([fresh], NOW).readyNowCount],
    [0, [], 0, nextReview, 1, 1, 1, 1, 1, 1]);
});

test('8:00 AM daily study plan locks, shrinks on abandonment, routes secondary modes, waits on FSRS steps, and forecasts tomorrow', () => {
  const activityDate = new Date(); activityDate.setHours(12, 0, 0, 0);
  const persistence = new DriveSyncService(new MemoryStorage());
  persistence.saveWords(Array.from({ length: 30 }, (_, i) => word(String(i), { monthYear: 'October 2026', courseId: 'english' })));
  persistence.refreshNotebooks(); persistence.setActiveNotebook('October 2026 Vocabulary');
  const initS = ensureDailyStudyPlan(persistence, { now: activityDate });
  const initial = buildScheduledPracticeSession(getScheduledPracticeWords(persistence), initS, { now: activityDate });
  assert.equal(initial.wordCount, 20);
  const initialIds = new Set(initial.exercises.map(e => e.wordId)), answeredIds = initial.exercises.slice(0, 7).map(e => e.wordId);
  for (let i = 0; i < answeredIds.length; i++) recordExerciseResult({ wordId: answeredIds[i], exerciseType: 'daily-typed-recall', recallType: 'free-recall', correct: i % 2 === 0, occurredAt: activityDate.toISOString() }, persistence);
  const st = persistence.getSettings(), next = buildScheduledPracticeSession(getScheduledPracticeWords(persistence), st, { now: activityDate });
  assert.deepEqual([st.reviewsToday, next.wordCount, next.dailyPlan.completedTodayCount, next.dailyPlan.practicedTodayCount, next.dailyPlan.remainingTodayCount, next.dailyPlan.waitingTodayCount, next.dailyPlan.reviseTomorrowCount, next.dailyPlan.deferredCount, next.dailyGoalComplete, next.exercises.some(e => answeredIds.includes(e.wordId)), next.exercises.every(e => initialIds.has(e.wordId))],
    [7, 13, 0, 7, 20, 7, 0, 10, false, false, true]);

  assert.equal(DAILY_EVALUATION_HOUR, 8);
  const before8 = new Date(2026, 9, 10, 7, 30), after8 = new Date(2026, 9, 10, 8, 15), yest = new Date(after8.getTime() - DAY_MS);
  assert.deepEqual([studyDayKey(before8), studyDayKey(after8), getStudyDayStart(after8).getHours(), getNextStudyDayStart(after8).getHours()], ['2026-10-09', '2026-10-10', 8, 8]);
  const allWords = [
    ...Array.from({ length: 18 }, (_, i) => ({ ...answer(word(`rev-${i}`), yest), nextReviewDate: new Date(after8.getTime() - (i + 1) * 60000).toISOString() })),
    ...Array.from({ length: 12 }, (_, i) => word(`new-${i}`, { createdAt: yest.toISOString(), nextReviewDate: after8.toISOString() }))
  ];
  const plan = evaluateDailyStudyPlan(allWords, { practiceSessionSize: 20 }, { now: after8 });
  assert.deepEqual([plan.plannedTodayCount, plan.reviseTodayCount, plan.learnTodayCount, plan.reviseTomorrowCount, plan.deferredCount], [20, 14, 6, 0, 10]);
  const t5 = new Date(after8.getTime() + 5 * 60000), updatedWords = allWords.map(i => i.id === plan.reviseToday[0].id ? answer(i, t5) : i);
  const afterOne = evaluateDailyStudyPlan(updatedWords, { practiceSessionSize: 20, dailyStudyPlan: plan.snapshot }, { now: t5 });
  assert.deepEqual([afterOne.completedTodayCount, afterOne.remainingTodayCount, afterOne.reviseTomorrowCount, afterOne.deferredCount], [1, 19, 0, 10]);
  const plannedIds = new Set(plan.allPlannedTodayWords.map(i => i.id));
  const opts = { now: t5, settings: { practiceSessionSize: 20, dailyStudyPlan: plan.snapshot }, useDailyPlan: true, allowCompletedPlanWords: true };
  for (const mode of ['flashcards', 'visual-match', 'match-sprint']) {
    const sel = selectModeWords(updatedWords, { mode, limit: 6, ...opts });
    assert.deepEqual([sel.length, sel.every(i => plannedIds.has(i.id))], [6, true]);
  }
  const ch = selectPracticeWords(updatedWords, { mode: 'choose-word', limit: 10, ...opts });
  assert.deepEqual([ch.length, ch.every(i => plannedIds.has(i.id))], [10, true]);

  // Learning steps wait until due then complete after graduation; recognition/mistakes stay pending
  const noon = new Date(2026, 9, 10, 12), initL = word('learning', { nextReviewDate: noon.toISOString() });
  const lPlan = evaluateDailyStudyPlan([initL], {}, { now: noon }), lSettings = { dailyStudyPlan: lPlan.snapshot };
  let item = answer(initL, noon); const due = new Date(item.nextReviewDate);
  assert.equal(due - noon, 10 * 60000);
  for (const ref of [noon, new Date(due - 1)]) {
    const w = buildScheduledPracticeSession([item], lSettings, { now: ref });
    assert.deepEqual([w.wordCount, w.dailyPlan.completedTodayCount, w.dailyPlan.waitingTodayCount, w.dailyPlan.nextReadyAt, w.dailyPlan.isPlanComplete, w.dailyPlan.reviseTomorrowCount], [0, 0, 1, due.toISOString(), false, 0]);
  }
  assert.deepEqual(buildScheduledPracticeSession([item], lSettings, { now: due }).exercises.map(e => e.wordId), [item.id]);
  item = answer(item, due);
  const fin = buildScheduledPracticeSession([item], lSettings, { now: due });
  assert.ok(new Date(item.nextReviewDate) >= getNextStudyDayStart(due));
  assert.deepEqual([fin.dailyPlan.completedTodayCount, fin.dailyPlan.remainingTodayCount, fin.dailyPlan.isPlanComplete], [1, 0, true]);

  for (const overrides of [{ recallType: 'recognition', producedUnaided: false }, { correct: false, producedUnaided: false }]) {
    const initR = word('retry', { nextReviewDate: noon.toISOString() }), rPlan = evaluateDailyStudyPlan([initR], {}, { now: noon }), rItem = answer(initR, noon, overrides), rSet = { dailyStudyPlan: rPlan.snapshot };
    const w = buildScheduledPracticeSession([rItem], rSet, { now: noon });
    assert.deepEqual([w.wordCount, w.dailyPlan.isPlanComplete, w.dailyPlan.waitingTodayCount, w.dailyPlan.nextReadyAt], [0, false, 1, rItem.nextReviewDate]);
    const d = buildScheduledPracticeSession([rItem], rSet, { now: new Date(rItem.nextReviewDate) });
    assert.equal(d.wordCount, 1);
    if (overrides.correct === false) assert.equal(d.composition.weak, 1);
  }

  // Later-today reservation, tomorrow forecast, outside-plan replacement, and multi-sense locking/dedup
  const morn = new Date(2026, 9, 10, 9), later = new Date(2026, 9, 10, 16);
  const latW = [word('morning', { nextReviewDate: morn.toISOString() }), word('afternoon', { nextReviewDate: later.toISOString(), lastReviewedAt: new Date(2026, 9, 9, 16).toISOString(), srs: { repetitions: 4, lastRating: 'good' } })];
  const latP = evaluateDailyStudyPlan(latW, {}, { now: morn }), latS = buildScheduledPracticeSession(latW, { dailyStudyPlan: latP.snapshot }, { now: later });
  assert.deepEqual([latP.plannedTodayCount, latP.readyTodayCount, latP.waitingTodayCount, latP.nextReadyAt, latS.wordCount, latS.exercises.some(e => e.wordId === 'afternoon')], [2, 1, 1, later.toISOString(), 2, true]);

  const tom = getNextStudyDayStart(noon), nextDay = getNextStudyDayStart(tom), prev = new Date(2026, 9, 9, 12).toISOString();
  const rev = id => word(id, { lastReviewedAt: prev, srs: { repetitions: 4, lastRating: 'good' } });
  const tPlan = evaluateDailyStudyPlan([word('today-a'), word('today-b'), { ...rev('tomorrow'), nextReviewDate: tom.toISOString() }, { ...rev('last-minute'), nextReviewDate: new Date(nextDay - 1).toISOString() }, { ...rev('following-day'), nextReviewDate: nextDay.toISOString() }, word('untouched-tomorrow', { nextReviewDate: tom.toISOString() })], {}, { now: noon, targetSize: 1 });
  assert.deepEqual([tPlan.plannedTodayCount, tPlan.deferredCount, new Set(tPlan.reviseTomorrow.map(i => i.id)), tPlan.scheduledTomorrowCount], [1, 1, new Set(['tomorrow', 'last-minute']), 2]);

  const p2 = new DriveSyncService(new MemoryStorage());
  p2.saveWords(['a', 'b', 'c'].map(id => word(id, { monthYear: 'October 2026', courseId: 'english' })));
  p2.refreshNotebooks(); p2.setActiveNotebook('October 2026 Vocabulary');
  const f1 = ensureDailyStudyPlan(p2, { now: noon, targetSize: 2 }), selSet = new Set([...f1.dailyStudyPlan.reviseIds, ...f1.dailyStudyPlan.learnIds]);
  const outside = p2.getWords().find(i => !selSet.has(i.id));
  p2.saveWords(p2.getWords().map(i => i.id === outside.id ? answer(i, noon) : i));
  const f2 = ensureDailyStudyPlan(p2, { now: noon, targetSize: 2 }), ids2 = [...f2.dailyStudyPlan.reviseIds, ...f2.dailyStudyPlan.learnIds];
  assert.deepEqual([ids2.length, ids2.includes(outside.id), ensureDailyStudyPlan(p2, { now: noon, targetSize: 2 }).dailyStudyPlan], [2, true, f2.dailyStudyPlan]);

  const homos = [word('bank-a', { word: 'bank', nextReviewDate: noon.toISOString() }), word('bank-b', { word: 'bank', nextReviewDate: noon.toISOString() })];
  const hInit = evaluateDailyStudyPlan(homos, {}, { now: noon }), hPick = hInit.allPlannedTodayWords[0];
  const hUpd = homos.map(i => i.id === hPick.id ? answer(i, noon) : i), hSet = { dailyStudyPlan: hInit.snapshot };
  const hWait = evaluateDailyStudyPlan(hUpd, hSet, { now: noon });
  assert.deepEqual([hWait.plannedTodayCount, hWait.waitingTodayCount, hWait.readyTodayCount, hWait.allPlannedTodayWords.map(i => i.id), buildScheduledPracticeSession(hUpd, hSet, { now: new Date(hWait.nextReadyAt) }).exercises.map(e => e.wordId)], [1, 1, 0, [hPick.id], [hPick.id]]);

  const chosen = word('bank-today', { word: 'bank', nextReviewDate: noon.toISOString() });
  const sibs = ['bank-tomorrow-a', 'bank-tomorrow-b'].map(id => word(id, { word: 'BANK', nextReviewDate: tom.toISOString(), lastReviewedAt: prev, srs: { repetitions: 4, lastRating: 'good' } }));
  const sPlan = evaluateDailyStudyPlan([chosen, ...sibs], {}, { now: noon }), resting = answer(chosen, noon, { learnerRating: 'easy' });
  assert.ok(new Date(resting.nextReviewDate) >= nextDay);
  const sAfter = evaluateDailyStudyPlan([resting, ...sibs], { dailyStudyPlan: sPlan.snapshot }, { now: noon });
  assert.deepEqual([sPlan.allPlannedTodayWords.map(i => i.id), sAfter.allPlannedTodayWords.map(i => i.id), sAfter.reviseTomorrowCount, sAfter.scheduledTomorrowCount, sibs.some(i => i.id === sAfter.reviseTomorrow[0].id)], [[chosen.id], [chosen.id], 1, 1, true]);
});

test('study program: streaks, DST/400d span, reminder defaults & copy, app updates, and multi-device goal sync', async () => {
  const today = new Date(2026, 8, 5, 12), activity = { '2026-09-03': 3, '2026-09-04': 8 };
  assert.deepEqual([streakFromActivity(activity, today), streakFromActivity({ ...activity, '2026-09-05': 5 }, today), streakFromActivity(activity, new Date(2026, 8, 6)), streakFromActivity({ '2026-09-10': 8 }, today)], [2, 3, 0, 0]);
  const longAct = {};
  for (let i = 0; i < 400; i++) { const d = new Date(today); d.setDate(d.getDate() - i); longAct[localDateKey(d)] = 1; }
  assert.deepEqual([streakFromActivity(longAct, today), currentStudyStats({ reviewActivity: longAct }, new Date(2026, 8, 6)).reviewsToday], [400, 0]);

  const svc = new DriveSyncService(new MemoryStorage()); svc.updateSettings({ dailyGoal: 2 });
  svc.recordReview(new Date(2026, 8, 4, 12));
  assert.equal(svc.read('keepvocab_settings').dailyStreak, 0);
  svc.recordReview(new Date(2026, 8, 4, 12)); svc.recordReview(today); svc.recordReview(today); svc.recordReview(today);
  assert.deepEqual([svc.read('keepvocab_settings').dailyStreak, svc.read('keepvocab_settings').reviewsToday], [2, 3]);

  for (const dueCount of [0, 1, 54]) {
    const p = buildSmartReminderPlan({ dueCount, reviewsToday: 2, streak: 15, courseName: 'Vocabulary', now: today });
    assert.doesNotMatch(p.title + p.body, /\d/); assert.match(p.title, /Vocabulary/);
  }
  assert.equal(buildStreakMaintenancePlan({ streak: 5, now: new Date(2026, 8, 5, 23, 30) }), null);

  const calls = [];
  globalThis.Capacitor = { getPlatform: () => 'android', Plugins: { LocalNotifications: { checkPermissions: async () => ({ display: 'granted' }), cancel: async v => calls.push(['cancel', v]), schedule: async v => calls.push(['schedule', v]) } } };
  try {
    const nextAt = new Date(2026, 8, 6, 19);
    await scheduleDailyReminder({ repeat: false, nextAt });
    assert.deepEqual([calls[1][1].notifications[0].schedule.at, calls[0][1].notifications.length], [nextAt, 8]);
    await cancelDailyReminder(); assert.equal(calls.at(-1)[0], 'cancel');
  } finally { delete globalThis.Capacitor; }

  const asset = { name: 'KeepVocab-1.7.0-Android-release.apk', browser_download_url: 'https://github.com/RODIONOLIINYK/KeepVocab/releases/download/v1.7.0/KeepVocab-1.7.0-Android-release.apk', size: 100, digest: 'sha256:' + 'a'.repeat(64) };
  const rel = { tag_name: 'v1.7.0', assets: [asset] };
  assert.deepEqual([selectRelease(rel, 'android', '1.6.1').version, selectRelease(rel, 'darwin', '1.6.1'), selectRelease({ ...rel, prerelease: true }, 'android', '1.6.1'), selectRelease({ ...rel, assets: [{ ...asset, digest: null }] }, 'android', '1.6.1'), selectRelease({ ...rel, assets: [{ ...asset, browser_download_url: 'https://evil.example/update.apk' }] }, 'android', '1.6.1'), selectRelease(rel, 'android', '1.8.0'), compareVersions('1.10.0', '1.9.0'), compareVersions('v1.7.0-beta', '1.6.0')],
    ['1.7.0', null, null, null, null, null, 1, 0]);

  const timers = []; let checked = 0;
  globalThis.keepVocabDesktop = { checkForUpdates: async () => (++checked, { status: 'available', update: { version: '9.0.0' } }) };
  try {
    startAutomaticUpdateChecks({ document: { hidden: false, addEventListener() {}, createElement() { assert.fail('Background update checks must not create UI'); } }, navigator: { onLine: true }, setTimeout: fn => timers.push(fn), setInterval() {} });
    timers[0](); await new Promise(r => setImmediate(r));
    assert.equal(checked, 1);
  } finally { delete globalThis.keepVocabDesktop; }

  const remSvc = new DriveSyncService(new MemoryStorage());
  assert.deepEqual([remSvc.getSettings().reminderEnabled, remSvc.getSettings().reminderExplicitlyDisabled], [true, false]);
  const mRem = mergeDriveSettings(
    { updatedAt: '2026-09-04T10:00:00.000Z', courseProfiles: { english: { updatedAt: '2026-09-04T10:00:00.000Z', dailyGoal: 20, reminderEnabled: true, reviewStartMoments: ['2026-09-01T18:30:00.000Z'] } } },
    { updatedAt: '2026-09-05T12:00:00.000Z', courseProfiles: { english: { updatedAt: '2026-09-05T12:00:00.000Z', dailyGoal: 25, reminderEnabled: false, reviewStartMoments: ['2026-09-02T19:00:00.000Z'] } } }
  );
  const off = remSvc.updateSettings({ reminderEnabled: false });
  assert.deepEqual([mRem.reminderEnabled, mRem.dailyGoal, mRem.reviewStartMoments.length, off.reminderEnabled, off.reminderExplicitlyDisabled], [true, 25, 2, false, true]);

  const ps = new MemoryStorage(), ls = new MemoryStorage(); ps.setItem('keepvocab_device_id', 'phone'); ls.setItem('keepvocab_device_id', 'laptop');
  const phone = new DriveSyncService(ps), laptop = new DriveSyncService(ls); phone.isFreshInstall = false; laptop.isFreshInstall = false;
  const day = new Date(); phone.updateSettings({ dailyGoal: 35 }); phone.recordReview(day); phone.recordReview(day); phone.recordReview(day);
  for (let i = 0; i < 4; i++) laptop.recordReview(day);
  const pSnap = phone.getSettings(), lSnap = { ...laptop.getSettings(), updatedAt: new Date(Date.now() + 60_000).toISOString() };
  lSnap.courseProfiles.english.updatedAt = lSnap.updatedAt;
  for (const m of [mergeDriveSettings(lSnap, pSnap), mergeDriveSettings(pSnap, lSnap)]) assert.deepEqual([m.dailyGoal, m.reviewsToday], [35, 7]);

  const older = { courseProfiles: { english: { updatedAt: '2026-09-05T12:00:00.000Z', dailyGoal: 15, practiceSessionSize: 10, practicePreferenceUpdatedAt: { dailyGoal: '2026-09-01T08:00:00.000Z', practiceSessionSize: '2026-09-03T08:00:00.000Z' } } } };
  const newer = { courseProfiles: { english: { updatedAt: '2026-09-02T12:00:00.000Z', dailyGoal: 40, practiceSessionSize: 30, practicePreferenceUpdatedAt: { dailyGoal: '2026-09-02T08:00:00.000Z', practiceSessionSize: '2026-09-02T08:00:00.000Z' } } } };
  assert.deepEqual([mergeDriveSettings(older, newer).dailyGoal, mergeDriveSettings(older, newer).practiceSessionSize, mergeDriveSettings(newer, older).dailyGoal], [40, 10, 40]);

  const gSvc = new DriveSyncService(new MemoryStorage()); gSvc.updateSettings({ dailyGoal: 20 });
  assert.equal(gSvc.getSettings().practicePreferenceUpdatedAt?.dailyGoal, undefined);
  gSvc.updateSettings({ dailyGoal: 22 });
  assert.ok(gSvc.getSettings().practicePreferenceUpdatedAt.dailyGoal);
});
