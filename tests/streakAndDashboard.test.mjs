import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_STREAK_FREEZES, autoApplyStreakFreezes, bankedStreakFreezes, buildStreakWindow,
  getStreakSummary, longestStreakFromActivity, nextStreakMilestone, shouldAwardStreakFreeze, streakFromActivity
} from '../js/services/studyActivity.js';
import { DriveSyncService, MemoryStorage, mergeDriveSettings } from '../js/services/driveSync.js';
import { dashboardWorkoutState, streakPrompt } from '../js/components/DashboardView.js';
import { renderStreakCelebrationMarkup } from '../js/components/StreakCelebration.js';
import { comboCelebrationConfig, isComboMilestone, renderComboCelebrationMarkup } from '../js/components/ComboCelebration.js';
import { getInteractionSoundProfile } from '../js/services/interactionSound.js';
import { appendStudyMoment, buildSmartReminderPlan, buildStreakMaintenancePlan, formatReminderTime, getHabitReminderTime, getNextReminderAt, getStreakReminderTime, normalizeReminderTime } from '../js/services/reminderService.js';
import { buildScheduledPracticeSession, buildQuickRound } from '../js/services/dailySession.js';
import { evaluateDailyStudyPlan } from '../js/services/wordSelection.js';
import { applyExerciseResultToWord } from '../js/services/exerciseResult.js';
import { localDateKey } from '../js/utils/dates.js';

const withDispatch = (fn) => {
  const events = [], orig = globalThis.dispatchEvent;
  globalThis.dispatchEvent = e => (events.push(e), true);
  try { return fn(events); } finally { if (orig === undefined) delete globalThis.dispatchEvent; else globalThis.dispatchEvent = orig; }
};

test('streak freezes, awards, auto-apply, longest/windows/summary, event emission, and Drive merge', () => {
  const act = { '2026-11-18': 4, '2026-11-19': 6, '2026-11-20': 5 }, nov22 = new Date(2026, 10, 22, 12);
  assert.deepEqual([
    streakFromActivity(act, nov22), streakFromActivity(act, nov22, ['2026-11-21']),
    streakFromActivity({ ...act, '2026-11-22': 2 }, nov22, ['2026-11-21']),
    streakFromActivity({ ...act, '2026-11-22': 2 }, nov22, ['2026-11-21'], 4),
    streakFromActivity({ ...act, '2026-11-22': 4 }, nov22, ['2026-11-21'], 4),
    streakFromActivity({}, nov22, ['2026-11-21'])
  ], [0, 3, 4, 3, 4, 0]);

  assert.deepEqual([
    shouldAwardStreakFreeze(2, '2026-11-20', [], []), shouldAwardStreakFreeze(3, '2026-11-20', [], []),
    shouldAwardStreakFreeze(3, '2026-11-20', ['2026-11-20'], []), shouldAwardStreakFreeze(7, '2026-11-24', ['2026-11-20'], []),
    shouldAwardStreakFreeze(14, '2026-12-01', ['2026-11-20', '2026-11-24'], []),
    bankedStreakFreezes(['2026-11-20', '2026-11-24'], ['2026-11-26']),
    shouldAwardStreakFreeze(14, '2026-12-01', ['2026-11-20', '2026-11-24'], ['2026-11-26']),
    bankedStreakFreezes(['2026-11-01', '2026-11-08', '2026-11-15'], [])
  ], [false, true, false, true, false, 1, true, MAX_STREAK_FREEZES]);

  const gAct = { '2026-11-18': 3, '2026-11-19': 4, '2026-11-20': 2 };
  const m1 = autoApplyStreakFreezes({ dailyGoal: 2, reviewActivity: gAct, streakFreezeAwards: ['2026-11-20'], streakFreezeDates: [] }, new Date(2026, 10, 22, 10));
  const m2 = autoApplyStreakFreezes({ dailyGoal: 2, reviewActivity: gAct, streakFreezeAwards: ['2026-11-20'], streakFreezeDates: [] }, new Date(2026, 10, 23, 10));
  const m3 = autoApplyStreakFreezes({ dailyGoal: 2, reviewActivity: gAct, streakFreezeAwards: ['2026-11-15', '2026-11-20'], streakFreezeDates: [] }, new Date(2026, 10, 23, 10));
  assert.deepEqual([m1.changed, m1.appliedDates, m2.changed, m2.appliedDates, m3.changed, m3.appliedDates], [true, ['2026-11-21'], false, [], true, ['2026-11-21', '2026-11-22']]);

  const hAct = { '2026-10-01': 20, '2026-10-02': 20, '2026-10-03': 20, '2026-10-04': 20, '2026-10-05': 20, '2026-11-19': 20, '2026-11-21': 20, '2026-11-22': 4 };
  const week = buildStreakWindow(hAct, ['2026-11-20'], { days: 7, dailyGoal: 20, now: nov22 });
  const sum = getStreakSummary({ reviewActivity: hAct, streakFreezeDates: ['2026-11-20'], streakFreezeAwards: ['2026-11-19'], dailyGoal: 20 }, nov22);
  assert.deepEqual([longestStreakFromActivity(hAct, ['2026-11-20'], 0, 20), nextStreakMilestone(5), week.length,
    week.find(d => d.dateKey === '2026-11-19').status, week.find(d => d.dateKey === '2026-11-20').status,
    week.find(d => d.dateKey === '2026-11-21').status, week.find(d => d.dateKey === '2026-11-22').status,
    sum.currentStreak, sum.longestStreak, sum.atRisk, sum.bankedFreezes, sum.activeDaysLast28, sum.monthWindow.length],
    [5, { target: 7, previous: 3, remaining: 2, progressPercent: 50 }, 7, 'goal', 'frozen', 'goal', 'at-risk', 3, 5, false, 0, 3, 28]);

  withDispatch(events => {
    const svc = new DriveSyncService(new MemoryStorage()); svc.updateSettings({ dailyGoal: 2 });
    const today = new Date(), dM2 = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 2, 12), dM1 = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12);
    svc.recordReview(dM2); svc.recordReview(dM2); svc.recordReview(dM1); svc.recordReview(dM1);
    svc.recordReview(today);
    assert.deepEqual([events.filter(e => e.type === 'keepvocab:streak-extended').length, events.filter(e => e.type === 'keepvocab:goal-reached').length], [0, 0]);
    svc.recordReview(today);
    const se = events.find(e => e.type === 'keepvocab:streak-extended');
    assert.deepEqual([se.detail.streak, se.detail.milestone, se.detail.earnedFreeze, se.detail.bankedFreezes, events.filter(e => e.type === 'keepvocab:goal-reached').length], [3, 3, true, 1, 1]);
    svc.recordReview(today);
    assert.deepEqual([events.filter(e => e.type === 'keepvocab:goal-reached').length, events.filter(e => e.type === 'keepvocab:streak-extended').length], [1, 1]);
    const prot = svc.ensureStreakProtection(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 2, 12));
    assert.deepEqual([prot.appliedDates, prot.streak, prot.bankedFreezes], [[localDateKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 12))], 3, 0]);

    // Freeze announcement fires once on app open or unfinished goal start
    for (const apply of [s => s.ensureStreakProtection(today), s => s.recordReview(today)]) {
      const s2 = new DriveSyncService(new MemoryStorage()); s2.updateSettings({ dailyGoal: 2, streakFreezeAwards: [localDateKey(dM2)] });
      s2.recordReview(dM2); s2.recordReview(dM2); events.length = 0; apply(s2); s2.ensureStreakProtection(today);
      assert.deepEqual(events.filter(e => e.type === 'keepvocab:streak-protected').map(e => e.detail), [{ streak: 1, appliedDates: [localDateKey(dM1)] }]);
    }

    // Reaching daily goal extends streak once with previousStreak & date
    const s3 = new DriveSyncService(new MemoryStorage()); s3.updateSettings({ dailyGoal: 2 }); events.length = 0;
    s3.recordReview(dM1); s3.recordReview(dM1); assert.equal(events.filter(e => e.type === 'keepvocab:streak-extended').length, 0);
    s3.recordReview(today); assert.equal(events.filter(e => e.type === 'keepvocab:streak-extended').length, 0);
    s3.recordReview(today); s3.recordReview(today);
    const ext = events.filter(e => e.type === 'keepvocab:streak-extended').map(e => e.detail);
    assert.equal(ext.length, 1);
    assert.deepEqual([ext[0].streak, ext[0].previousStreak, ext[0].date], [2, 1, localDateKey(today)]);
  });

  const merged = mergeDriveSettings(
    { courseProfiles: { english: { updatedAt: '2026-11-22T10:00:00.000Z', longestStreak: 12, streakFreezeAwards: ['2026-11-10'], streakFreezeDates: ['2026-11-12'], exerciseActivityByDevice: { phone: { '2026-11-21': 4 } } } } },
    { courseProfiles: { english: { updatedAt: '2026-11-22T11:00:00.000Z', longestStreak: 9, streakFreezeAwards: ['2026-11-17'], streakFreezeDates: [], exerciseActivityByDevice: { laptop: { '2026-11-22': 5 } } } } }
  );
  assert.deepEqual([merged.longestStreak, merged.streakFreezeAwards, merged.streakFreezeDates, bankedStreakFreezes(merged.streakFreezeAwards, merged.streakFreezeDates)], [12, ['2026-11-10', '2026-11-17'], ['2026-11-12'], 1]);
});

test('three answers secure a day once, while the full goal fires separately', () => {
  withDispatch(events => {
    const svc = new DriveSyncService(new MemoryStorage());
    svc.updateSettings({ dailyGoal: 6 });
    svc.recordReview();
    svc.recordReview();
    const partial = getStreakSummary(svc.getSettings());
    assert.equal(partial.streakRemaining, 1);
    assert.match(streakPrompt(partial), /1 exercise to start/);
    svc.recordReview();
    const safe = getStreakSummary(svc.getSettings());
    assert.equal(safe.streakSafeToday, true);
    assert.equal(safe.weekWindow.at(-1).status, 'streak');
    assert.equal(safe.goalReachedToday, false);
    assert.equal(events.filter(e => e.type === 'keepvocab:goal-reached').length, 0);
    for (let i = 0; i < 4; i++) svc.recordReview();
    assert.equal(events.filter(e => e.type === 'keepvocab:streak-extended').length, 1);
    assert.equal(events.filter(e => e.type === 'keepvocab:goal-reached').length, 1);
  });
});

test('short streak days survive goal changes, midnight, offline merges and freezes', () => {
  const svc = new DriveSyncService(new MemoryStorage()), today = new Date();
  const day = offset => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, 0, 1);
  svc.updateSettings({ dailyGoal: 1 });
  svc.recordReview(day(-3));
  svc.updateSettings({ dailyGoal: 20 });
  for (const offset of [-2, -1]) for (let i = 0; i < 3; i++) svc.recordReview(day(offset));
  const stats = getStreakSummary(svc.getSettings());
  assert.deepEqual([stats.currentStreak, stats.atRisk, stats.bankedFreezes], [3, true, 1]);
  const protectedDay = svc.ensureStreakProtection(day(1));
  assert.deepEqual(protectedDay.appliedDates, [localDateKey(today)]);
  const phone = new DriveSyncService(new MemoryStorage());
  phone.recordReview(day(1)); phone.recordReview(day(1));
  svc.recordReview(day(1));
  const merged = mergeDriveSettings(phone.getSettings(), svc.getSettings());
  const s = getStreakSummary(merged, day(1));
  assert.deepEqual([s.currentStreak, s.protectedYesterday, s.reviewsToday, s.activeDaysLast7], [4, true, 3, 4]);
  assert.equal(getStreakSummary(mergeDriveSettings(merged, phone.getSettings()), day(1)).reviewsToday, 3);
});

test('quick rounds prioritize due cards and avoid rescheduling resting or repeated cards', () => {
  const now = new Date(2026, 11, 12, 14);
  const word = { id: 'one', word: 'one', definition: 'A single thing', nextReviewDate: now.toISOString() };
  const later = { ...word, id: 'two', word: 'two', nextReviewDate: new Date(+now + 86400000).toISOString() };
  const round = buildQuickRound([later, word], {}, 3, now);
  assert.deepEqual(round.map(r => [r.word.id, r.scheduled, r.typed]), [['one', true, false], ['two', false, false], ['one', false, true]]);
  assert.equal(buildQuickRound([later], {}, 1, now)[0].typed, true);
  assert.equal(buildQuickRound([], {}, 3, now).length, 0);
  assert.equal(buildQuickRound([word], {}, 0, now).length, 0);
});

test('celebrations, combo milestones and interaction sounds', () => {
  const now = new Date(), y = new Date(now), t2 = new Date(now); y.setDate(y.getDate() - 1); t2.setDate(t2.getDate() - 2);
  const celeb = renderStreakCelebrationMarkup({ streak: 7, previousStreak: 6, milestone: 7, earnedFreeze: true, bankedFreezes: 2 },
    { dailyGoal: 20, reviewActivity: { [localDateKey(t2)]: 20, [localDateKey(y)]: 20, [localDateKey(now)]: 20 } });
  assert.match(celeb, /7 day streak!/);
  assert.match(celeb, /\+1 Streak Freeze/);

  // Combo milestones & sounds
  assert.deepEqual([[4, 5, 6, 10, 15].map(isComboMilestone), [5, 10, 15].map(n => comboCelebrationConfig(n).tier)], [[false, true, false, true, true], ['blaze', 'super', 'legend']]);
  const h5 = renderComboCelebrationMarkup(5), h10 = renderComboCelebrationMarkup(10);
  for (const pat of [/5 in a row!/, /is-blaze/, /keepvocab-sprig-celebrate\.webp/, /combo-celebration-canvas/, /id="btn-combo-celebration-continue"/]) assert.match(h5, pat);
  for (const pat of [/10 in a row!/, /is-super/, /UNSTOPPABLE/]) assert.match(h10, pat);
  const c5 = getInteractionSoundProfile('combo5'), c10 = getInteractionSoundProfile('combo10');
  assert.ok(c5.length >= 4 && c5.at(-1).frequency > c5[0].frequency && c10.length >= 5 && c10.at(-1).frequency > c10[0].frequency);

  const [suc, err, cor, wrg] = ['success', 'error', 'correct', 'wrong'].map(getInteractionSoundProfile);
  assert.ok(suc.length >= 2 && suc.at(-1).frequency > suc[0].frequency && err.at(-1).frequency < err[0].frequency && cor.at(-1).frequency > cor[0].frequency && wrg.at(-1).frequency < wrg[0].frequency);
  assert.notDeepEqual(cor, suc); assert.notDeepEqual(wrg, err);
  assert.ok([...suc, ...err, ...cor, ...wrg].every(t => t.duration <= 0.15 && t.volume >= 0.13));
  assert.ok(getInteractionSoundProfile('tap')[0].volume >= 0.1);
});

test('dashboardWorkoutState lifecycle and reminder timing helpers', () => {
  const empty = () => ({ exercises: [], wordCount: 0, estimatedMinutes: 0 });
  const mkPlan = ov => ({ practicedTodayCount: 0, waitingTodayCount: 0, completedTodayCount: 0, reviseTomorrowCount: 0, isPlanComplete: false, nextReadyAt: null, ...ov });

  const wStart = dashboardWorkoutState({ exercises: [{ wordId: 'ready' }], wordCount: 1, estimatedMinutes: 1 }, mkPlan({ waitingTodayCount: 2 }), true);
  assert.deepEqual([wStart.state, wStart.action], ['ready', 'Start practice']);
  assert.match(wStart.description, /1 word ready now/); assert.match(wStart.description, /2 words will be ready later/);

  const wCont = dashboardWorkoutState({ exercises: [{ wordId: 'ready' }], wordCount: 2, estimatedMinutes: 3 }, mkPlan({ practicedTodayCount: 1 }), true);
  assert.deepEqual([wCont.state, wCont.action], ['ready', 'Continue practice']); assert.match(wCont.description, /2 words ready now/);

  const nextReadyAt = new Date(2026, 9, 23, 12, 10).toISOString();
  const wWait = dashboardWorkoutState(empty(), mkPlan({ waitingTodayCount: 1, nextReadyAt }), true);
  assert.deepEqual([wWait.state, wWait.action], ['waiting', 'Explore your library']);
  assert.match(wWait.description, /1 word/); assert.ok(wWait.description.includes(new Date(nextReadyAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))); assert.doesNotMatch(wWait.description, /finished|complete|caught up/i);

  const wStale = dashboardWorkoutState(empty(), mkPlan({ waitingTodayCount: 2, isPlanComplete: true, completedTodayCount: 3 }), true);
  assert.equal(wStale.state, 'waiting'); assert.match(wStale.description, /2 words/); assert.match(wStale.description, /next review/i); assert.doesNotMatch(wStale.description, /finished|complete|caught up/i);

  const wDone1 = dashboardWorkoutState(empty(), mkPlan({ isPlanComplete: true, completedTodayCount: 3, reviseTomorrowCount: 1 }), true);
  assert.deepEqual([wDone1.state, wDone1.action], ['complete', 'Explore your library']);
  assert.match(wDone1.description, /finished 3 words/); assert.match(wDone1.description, /1 word scheduled for the next study day/);

  const wDone2 = dashboardWorkoutState(empty(), mkPlan({ isPlanComplete: true, completedTodayCount: 1 }), true);
  assert.equal(wDone2.state, 'complete'); assert.match(wDone2.description, /finished 1 word in today’s plan/); assert.match(wDone2.description, /next plan starts at 8:00 AM/);

  const wRest = dashboardWorkoutState(empty(), mkPlan(), true);
  assert.deepEqual([wRest.state, wRest.action], ['resting', 'Explore your library']); assert.match(wRest.description, /fresh plan arrives at 8:00 AM/); assert.doesNotMatch(wRest.description, /finished|completed/i);

  const wEmpty = dashboardWorkoutState(empty(), mkPlan(), false);
  assert.deepEqual([wEmpty.state, wEmpty.action], ['empty', 'Add your first word']); assert.match(wEmpty.description, /Save a word/);

  // FSRS transition ready -> waiting -> ready
  const now = new Date(2026, 9, 23, 12), init = { id: 'sprout', word: 'sprout', definition: 'To begin growing.', box: 1, createdAt: new Date(+now - 86400000).toISOString(), nextReviewDate: now.toISOString() };
  const settings = { dailyStudyPlan: evaluateDailyStudyPlan([init], {}, { now }).snapshot };
  const before = buildScheduledPracticeSession([init], settings, { now });
  assert.equal(dashboardWorkoutState(before, before.dailyPlan, true).state, 'ready');
  const answered = applyExerciseResultToWord(init, { wordId: init.id, exerciseType: 'daily-typed-recall', recallType: 'free-recall', correct: true, producedUnaided: true, hintsUsed: 0, responseTimeMs: 3000, occurredAt: now.toISOString() }).word;
  const due = new Date(answered.nextReviewDate);
  assert.ok(due > now && due < new Date(2026, 9, 24, 8));
  for (const at of [now, new Date(+due - 1)]) {
    const waiting = buildScheduledPracticeSession([answered], settings, { now: at });
    assert.deepEqual([waiting.dailyPlan.completedTodayCount, waiting.dailyPlan.isPlanComplete, dashboardWorkoutState(waiting, waiting.dailyPlan, true).state], [0, false, 'waiting']);
  }
  const retry = buildScheduledPracticeSession([answered], settings, { now: due }), rw = dashboardWorkoutState(retry, retry.dailyPlan, true);
  assert.deepEqual([rw.state, rw.action], ['ready', 'Continue practice']);

  // Reminder timing & engagement helpers
  assert.deepEqual([normalizeReminderTime('7:05'), normalizeReminderTime('23:59'), normalizeReminderTime('25:00')], ['07:05', '23:59', '19:00']);
  assert.deepEqual([getNextReminderAt('19:00', new Date(2026, 7, 14, 18, 30)).getDate(), getNextReminderAt('19:00', new Date(2026, 7, 14, 20, 30)).getDate()], [14, 15]);
  assert.match(formatReminderTime('19:00', 'en-US'), /7:00 PM/);
  const moments = [new Date(2026, 7, 10, 20, 5), new Date(2026, 7, 11, 20, 20), new Date(2026, 7, 12, 19, 55)].map(d => d.toISOString());
  assert.deepEqual([getHabitReminderTime(moments, '19:00', new Date(2026, 7, 14, 12)), getHabitReminderTime(moments.slice(0, 2), '19:00', new Date(2026, 7, 14, 12))], ['20:00', '19:00']);
  const firstM = appendStudyMoment([], new Date(2026, 7, 14, 9));
  assert.deepEqual(appendStudyMoment(firstM, new Date(2026, 7, 14, 19)), firstM);

  const p1 = buildSmartReminderPlan({ preferredTime: '19:00', smartTiming: false, dueCount: 3, reviewsToday: 0, dailyGoal: 5, streak: 4, now: new Date(2026, 7, 14, 12) });
  assert.deepEqual([p1.time, p1.route, p1.summary], ['19:00', 'review', '3 due']);
  assert.doesNotMatch(p1.title, /\d/); assert.doesNotMatch(p1.body, /\d/);

  const p2 = buildSmartReminderPlan({ reviewsToday: 5, dailyGoal: 5, dueCount: 8, preferredTime: '19:00', now: new Date(2026, 7, 14, 9) });
  assert.deepEqual([p2.reason, p2.route, p2.repeat, p2.nextAt.getDate(), p2.nextAt.getHours()], ['goal-complete', 'review', false, 15, 19]);
  assert.match(p2.title, /fresh practice/i);

  const noon = new Date(2026, 7, 14, 12), sp = buildStreakMaintenancePlan({ primaryTime: '19:00', reviewsToday: 0, streak: 12, dueCount: 3, now: noon });
  assert.deepEqual([getStreakReminderTime('19:00'), sp.time, sp.route, sp.repeat,
    buildStreakMaintenancePlan({ primaryTime: '19:00', reviewsToday: 1, dailyGoal: 2, streak: 12, now: noon }).nextAt.getDate(),
    buildStreakMaintenancePlan({ primaryTime: '19:00', reviewsToday: 2, dailyGoal: 2, streak: 12, now: noon }).nextAt.getDate(),
    buildStreakMaintenancePlan({ enabled: false, primaryTime: '19:00', reviewsToday: 0, streak: 12, now: noon })],
    ['20:30', '20:30', 'quick', false, 14, 15, null]);
  assert.match(sp.title, /12-day streak/);
});

test('a same-day upgrade preserves short practice without regrading past days', () => {
  const storage = new MemoryStorage(), svc = new DriveSyncService(storage);
  const now = new Date(), prior = new Date(now), tomorrow = new Date(now);
  prior.setDate(now.getDate() - 1);
  tomorrow.setDate(now.getDate() + 1);
  svc.updateSettings({ reviewActivity: { [localDateKey(now)]: 3, [localDateKey(prior)]: 3 } });
  svc.ensureStreakProtection(now);
  const resumed = new DriveSyncService(storage);
  assert.equal(getStreakSummary(resumed.getSettings(), tomorrow).currentStreak, 1);
  resumed.updateSettings({ dailyGoal: 1 });
  assert.equal(getStreakSummary(resumed.getSettings(), tomorrow).currentStreak, 1);
});
