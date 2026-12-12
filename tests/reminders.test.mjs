import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReminderSchedule, cancelDailyReminder, getHabitReminderTime, getPracticeReadiness,
  getReminderStatus, openReminderSettings, REMINDER_CHANNEL_ID, reminderNotifications,
  scheduleDailyReminder, sendTestReminder, TEST_REMINDER_ID
} from '../js/services/reminderService.js';

const now = new Date(2026, 8, 30, 12);

async function withAndroid(options, fn) {
  const state = { scheduled: [], cancelled: [], calls: [], requests: 0, exactSettings: 0, pending: [] };
  const plugin = options.missingBridge ? null : {
    checkPermissions: async () => ({ display: options.permission || 'granted' }),
    requestPermissions: async () => (++state.requests, { display: options.requestedPermission || 'granted' }),
    areEnabled: async () => ({ value: options.enabled !== false }),
    checkExactNotificationSetting: async () => ({ exact_alarm: options.exact || 'denied' }),
    changeExactNotificationSetting: async () => { state.exactSettings++; },
    createChannel: async ch => { state.channel = ch; },
    listChannels: async () => ({ channels: [{ id: REMINDER_CHANNEL_ID, importance: options.blockedChannel ? 0 : 4 }] }),
    removeDeliveredNotifications: async v => { state.calls.push(['remove', v]); },
    cancel: async v => { state.cancelled.push(v); state.calls.push(['cancel', v]); const ids = new Set(v.notifications.map(i => i.id)); state.pending = state.pending.filter(i => !ids.has(i.id)); },
    schedule: async v => {
      state.scheduled.push(v); state.calls.push(['schedule', v]); const ids = new Set(v.notifications.map(i => i.id));
      state.pending = options.dropPending ? [] : [...state.pending.filter(i => !ids.has(i.id)), ...v.notifications.filter(i => i.schedule).map(({ id }) => ({ id }))];
      return { notifications: v.notifications.map(({ id }) => ({ id })) };
    },
    getPending: async () => ({ notifications: state.pending })
  };
  globalThis.Capacitor = options.missingBridge ? { getPlatform: () => 'android' }
    : { getPlatform: () => 'android', Plugins: { LocalNotifications: plugin, ReminderSettings: { openNotificationSettings: async () => { state.settingsOpened = true; } } } };
  try { return await fn(state, plugin); } finally { delete globalThis.Capacitor; }
}

test('streak rescue, follow-ups, late-evening escalation, and weekday/weekend habit medians', () => {
  const plan = buildReminderSchedule({ now, reviewsToday: 1, dailyGoal: 20, streak: 6 }), alarms = reminderNotifications(plan, plan.streakPlan);
  assert.deepEqual([plan.reason, alarms.length, alarms.filter(i => i.schedule.at.getDate() === now.getDate()).map(i => i.extra.reason)], ['studied-today', 8, ['streak-maintenance']]);
  assert.match(plan.streakPlan.body, /2 more exercises before midnight/); assert.match(plan.streakPlan.body, /milestone/);
  assert.equal(plan.streakPlan.route, 'quick');
  assert.equal(buildReminderSchedule({ now, reviewsToday: 3, dailyGoal: 20, streak: 7 }).streakPlan.nextAt.getDate(), 1);
  const complete = buildReminderSchedule({ now, reviewsToday: 20, dailyGoal: 20, streak: 7 });
  assert.equal(complete.streakPlan.nextAt.getDate(), 1); assert.match(complete.streakPlan.body, /Finish 3 exercises/);

  const live = buildReminderSchedule({ now, streak: 12 }), liveAlarms = reminderNotifications(live, live.streakPlan);
  assert.ok(liveAlarms.every(i => i.schedule.at && !i.schedule.on) && new Set(liveAlarms.map(i => i.id)).size === liveAlarms.length);
  assert.equal(liveAlarms.filter(i => i.extra.reason === 'streak-maintenance').length, 1);
  assert.ok(live.followUps.every(i => !/streak|12/.test(i.title + i.body))); assert.match(live.followUps.at(-1).body, /No catching up/);
  assert.deepEqual([buildReminderSchedule({ now, streak: 0 }).streakPlan, buildReminderSchedule({ now, streak: 12, streakReminderEnabled: false }).streakPlan, buildReminderSchedule({ now: new Date(2026, 8, 30, 23, 30), streak: 12 }).streakPlan], [null, null, null]);

  const moments = [new Date(2026, 8, 21, 19), new Date(2026, 8, 22, 19), new Date(2026, 8, 23, 19), new Date(2026, 8, 19, 10), new Date(2026, 8, 20, 10), new Date(2026, 8, 26, 10)].map(d => d.toISOString());
  const wknd = buildReminderSchedule({ now: new Date(2026, 9, 2, 20), reviewsToday: 1, reviewMoments: moments });
  assert.deepEqual([getHabitReminderTime(moments, '18:00', now), getHabitReminderTime(moments, '18:00', new Date(2026, 9, 3, 9)), getHabitReminderTime(moments.slice(0, 1), '18:00', now), wknd.time, wknd.nextAt.getDay()], ['19:00', '10:00', '18:00', '10:00', 6]);

  const late = new Date(2026, 8, 30, 21, 8), latePlan = buildReminderSchedule({ now: late, reviewsToday: 0, streak: 14, preferredTime: '19:00', smartTiming: false });
  assert.deepEqual([latePlan.streakPlan.finalCall, latePlan.streakPlan.time, latePlan.streakPlan.nextAt.getDate()], [true, '22:00', late.getDate()]);
  assert.match(latePlan.streakPlan.title, /Final call: protect your 14-day streak/i); assert.match(latePlan.streakPlan.body, /Midnight is close/);
  const sa = reminderNotifications(latePlan, latePlan.streakPlan).find(i => i.extra.reason === 'streak-maintenance');
  assert.deepEqual([sa.largeIcon, sa.iconColor], ['notif_sprig_reminder', '#EF4444']); assert.ok(sa.largeBody && sa.summaryText && sa.actionTypeId);

  const afterTen = buildReminderSchedule({ now: new Date(2026, 8, 30, 22, 20), reviewsToday: 0, streak: 29, preferredTime: '19:00', smartTiming: false });
  assert.deepEqual([afterTen.streakPlan.finalCall, afterTen.streakPlan.time], [true, '22:45']); assert.match(afterTen.streakPlan.body, /30-day milestone/);
});

test('practice mode readiness schedules SRS/24h top-up reminders and respects reliable recall & legacy history', () => {
  const studyTime = new Date(2026, 8, 30, 12, 0), practiceWords = [
    { id: 'w-1', word: 'resilient', definition: 'Able to recover quickly.', nextReviewDate: new Date(2026, 8, 30, 15, 0).toISOString(), practiceStats: { lastAnswerCorrect: false, attempts: 2 }, mistakes: { consecutiveFailures: 1 } },
    { id: 'w-2', word: 'eloquent', definition: 'Fluent or persuasive in speaking.', nextReviewDate: new Date(2026, 9, 3, 12, 0).toISOString(), practiceStats: { lastAnsweredAt: new Date(2026, 8, 29, 15, 20).toISOString(), lastAnswerCorrect: true, successfulRecallDays: ['2026-09-29'], attempts: 1 } }
  ];
  const plan = buildReminderSchedule({ now: studyTime, reviewsToday: 2, dailyGoal: 20, streak: 5, preferredTime: '19:00', smartTiming: false, practiceWords });
  assert.deepEqual([plan.practiceReadyPlan.reason, plan.practiceReadyPlan.readyCount, plan.practiceReadyPlan.time], ['practice-ready', 2, '15:00']);
  assert.match(plan.practiceReadyPlan.title, /2 review exercises ready in Practice Mode/); assert.match(plan.practiceReadyPlan.body, /18 more exercises to reach today’s goal/);
  const a0 = reminderNotifications(plan, plan.streakPlan)[0];
  assert.deepEqual([a0.extra.reason, a0.schedule.at.getDate(), a0.schedule.at.getHours()], ['practice-ready', studyTime.getDate(), 15]);

  const recalledAt = new Date(now.getTime() - 3_600_000);
  const reliable = { id: 'reliable', word: 'resilient', definition: 'Able to recover quickly.', nextReviewDate: new Date(now.getTime() - 86_400_000).toISOString(), practiceStats: { version: 2, attempts: 4, recalled: 4, successfulRecallDays: 4, lastAnswerCorrect: true, lastAnsweredAt: recalledAt.toISOString(), lastUnaidedRecallAt: recalledAt.toISOString() } };
  const r1 = getPracticeReadiness([reliable], now);
  assert.deepEqual([r1.readyNowCount, r1.nextReadyAt.getTime(), getPracticeReadiness([reliable], r1.nextReadyAt).readyNowCount], [0, recalledAt.getTime() + 86_400_000, 1]);

  const future = new Date(now.getTime() + 5 * 86_400_000);
  const legacy = { id: 'legacy', word: 'eloquent', definition: 'Fluent or persuasive in speaking.', nextReviewDate: future.toISOString(), practiceStats: { version: 1, attempts: 4, recalled: 4, lastAnswerCorrect: true, lastAnsweredAt: new Date(now.getTime() - 23 * 3_600_000).toISOString() } };
  const r2 = getPracticeReadiness([legacy], now);
  assert.deepEqual([r2.readyNowCount, r2.nextReadyAt.getTime(), getPracticeReadiness([legacy], new Date(now.getTime() + 7_200_000)).readyNowCount], [0, future.getTime(), 0]);
});

test('Android scheduling cancels old alarms/delivered warnings, respects exact alarms, permissions, channels, and macOS guard', async () => {
  await withAndroid({}, async state => {
    await scheduleDailyReminder(buildReminderSchedule({ now, streak: 5 }));
    await scheduleDailyReminder(buildReminderSchedule({ now, reviewsToday: 20, dailyGoal: 20, streak: 6 }));
    assert.ok(state.calls.at(-1)[1].notifications.every(i => i.schedule.at > new Date(2026, 9, 1)));
    assert.deepEqual(state.calls.map(([t]) => t), ['cancel', 'remove', 'schedule', 'cancel', 'remove', 'schedule']);
    await cancelDailyReminder(); assert.equal(state.calls.at(-1)[0], 'remove');
  });
  globalThis.keepVocabDesktop = { scheduleReminders: () => assert.fail('Reminders must never run on macOS'), cancelReminders: () => assert.fail('Reminders must never run on macOS') };
  try { assert.equal((await scheduleDailyReminder(buildReminderSchedule({ now }))).status, 'android-only'); await cancelDailyReminder(); } finally { delete globalThis.keepVocabDesktop; }

  await withAndroid({}, async state => {
    const res = await scheduleDailyReminder(buildReminderSchedule({ streak: 5, now: new Date(2026, 9, 5, 12) }));
    assert.deepEqual([res.status, res.exactAlarm, state.exactSettings, state.channel.id, (await getReminderStatus()).pendingCount], ['scheduled', 'denied', 0, REMINDER_CHANNEL_ID, 8]);
    assert.ok(state.scheduled[0].notifications.every(i => i.isExactNotification === false && i.schedule.allowWhileIdle));
  });
  await withAndroid({ exact: 'granted' }, async state => { await scheduleDailyReminder(buildReminderSchedule()); assert.ok(state.scheduled[0].notifications.every(i => i.isExactNotification === true)); });
  for (const [opts, status] of [[{ permission: 'denied' }, 'permission-required'], [{ enabled: false }, 'permission-required'], [{ blockedChannel: true }, 'channel-blocked']]) {
    await withAndroid(opts, async state => assert.deepEqual([(await scheduleDailyReminder(buildReminderSchedule())).status, state.requests, state.scheduled.length, state.cancelled.length], [status, 0, 0, 0]));
  }
  await withAndroid({ missingBridge: true }, async () => assert.deepEqual([(await scheduleDailyReminder()).status, (await getReminderStatus()).status], ['unavailable', 'unavailable']));
  await withAndroid({ dropPending: true }, () => assert.rejects(scheduleDailyReminder(buildReminderSchedule()), /did not save every reminder/));
  await withAndroid({ exact: 'granted' }, async (state, plugin) => {
    plugin.createChannel = async () => { throw Object.assign(new Error('not available'), { code: 'UNAVAILABLE' }); };
    assert.deepEqual([(await scheduleDailyReminder(buildReminderSchedule())).status, state.scheduled[0].notifications.length], ['scheduled', 7]);
  });
  await withAndroid({}, async (state, plugin) => {
    plugin.createChannel = async () => { throw new Error('Channel failed'); };
    await assert.rejects(scheduleDailyReminder(buildReminderSchedule()), /Channel failed/); assert.equal(state.cancelled.length, 0);
  });
});

test('Android test reminders, background alarms, visibility verification, and fallback warning overrides', async () => {
  await withAndroid({ permission: 'prompt' }, async state => {
    assert.equal((await sendTestReminder()).status, 'test-sent');
    const n = state.scheduled[0].notifications[0];
    assert.deepEqual([state.requests, state.cancelled.length, n.id, n.schedule, n.extra.route], [1, 0, TEST_REMINDER_ID, undefined, 'review']);
    await openReminderSettings(); await openReminderSettings({ exactAlarms: true });
    assert.deepEqual([state.settingsOpened, state.exactSettings], [true, 1]);
  });
  await withAndroid({ exact: 'granted' }, async state => {
    const before = Date.now(); assert.equal((await sendTestReminder({ delaySeconds: 60 })).status, 'test-scheduled');
    const n = state.scheduled[0].notifications[0];
    assert.ok(n.schedule.at.getTime() >= before + 60_000); assert.deepEqual([n.schedule.allowWhileIdle, n.isExactNotification, state.cancelled.length], [true, true, 0]);
  });
  await withAndroid({}, async state => {
    await scheduleDailyReminder(buildReminderSchedule()); await sendTestReminder({ delaySeconds: 60 });
    assert.deepEqual([(await getReminderStatus()).pendingCount, state.pending.length, state.cancelled.length], [7, 8, 1]);
    await cancelDailyReminder(); assert.deepEqual(state.pending, [{ id: TEST_REMINDER_ID }]);
  });
  await withAndroid({}, async state => { const res = await sendTestReminder({ delaySeconds: 60 }); assert.deepEqual([res.exactAlarm, state.scheduled[0].notifications[0].isExactNotification], ['denied', false]); });
  await withAndroid({ dropPending: true }, () => assert.rejects(sendTestReminder({ delaySeconds: 60 }), /did not save the background test/));
  await withAndroid({}, async (_s, plugin) => {
    plugin.getDeliveredNotifications = async () => ({ notifications: [] }); await assert.rejects(sendTestReminder(), /did not display/);
    plugin.getDeliveredNotifications = async () => ({ notifications: [{ id: TEST_REMINDER_ID }] }); assert.equal((await sendTestReminder()).status, 'test-sent');
  });
  await withAndroid({ exact: 'granted' }, async (_s, plugin) => {
    const orig = plugin.schedule; plugin.schedule = async v => ({ ...(await orig(v)), warning: { code: 'OS-PLUG-LNOT-0017' } });
    assert.deepEqual([(await scheduleDailyReminder(buildReminderSchedule())).exactAlarm, (await sendTestReminder({ delaySeconds: 60 })).exactAlarm], ['denied', 'denied']);
  });
});
