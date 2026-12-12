import { streakTarget } from './studyActivity.js';
import { localDateKey } from '../utils/dates.js';
import { isWordReadyForPractice, normalizeWordPracticeStats } from './wordSelection.js?v=18908';

export const DAILY_REMINDER_ID = 73001;
export const STREAK_REMINDER_ID = 73002;
export const TEST_REMINDER_ID = 73003;
export const REMINDER_CHANNEL_ID = 'keepvocab-practice';
export const REMINDER_ACTION_TYPE_ID = 'KEEPVOCAB_PRACTICE_ACTION';
export const REMINDER_HORIZON_DAYS = 7;

const DAY_MS = 86_400_000, MIN_SMART_HOUR = 8, MAX_SMART_MIN = 21 * 60 + 30;
const MIN_STREAK_MIN = 20 * 60 + 30, MAX_STREAK_MIN = 22 * 60, FINAL_RESCUE_MIN = 23 * 60 + 15, LAST_RESCUE_MIN = 23 * 60 + 30;
const STREAK_OPENED_KEY = 'keepvocab-streak-reminder-opened';
const STREAK_MILESTONES = new Set([3, 7, 14, 21, 30, 50, 75, 100, 365]);
const VALID_ROUTES = new Set(['dashboard', 'quick', 'learn', 'daily', 'weak', 'review', 'library', 'stats', 'spelling', 'choose', 'visual', 'match', 'speaking']);

const NOTIF_STYLE = {
  practice: { largeIcon: 'notif_sprig_thinking', iconColor: '#22A447', summaryText: '⚡ Quick workout' },
  habit: { largeIcon: 'notif_sprig_checkin', iconColor: '#22A447', summaryText: '🌱 Sprig check-in' },
  fresh: { largeIcon: 'notif_sprig_celebrate', iconColor: '#22A447', summaryText: '✨ Fresh round' },
  streak: { largeIcon: 'notif_sprig_reminder', iconColor: '#FF9600', summaryText: '🔥 Streak at risk' },
  finalCall: { largeIcon: 'notif_sprig_reminder', iconColor: '#EF4444', summaryText: '🚨 Midnight countdown' }
};
const DUE_REVIEW_COPY = [
  ['👀 Hi! It’s Sprig — time to practice', 'Your words are starting to fade. Two quick minutes right now locks them in before they slip away!'],
  ['⚡ Quick brain spark?', 'Your couch is cozy, but a fast vocab round feels way better. Jump in before those words go rusty!'],
  ['🌱 Your words won’t memorize themselves', 'Beat the forgetting curve right now — knock out a rapid practice round and walk away sharper.'],
  ['💬 Sprig has a quick challenge for you', 'Fresh words are queued up and waiting. Give it a couple of minutes and watch them click!']
];
const KEEP_LEARNING_COPY = [
  ['🌱 Ready for a quick win?', 'Two focused minutes today keeps your English sharp tomorrow. Tap in and surprise yourself!'],
  ['⚡ Time to wake up your vocabulary', 'No marathon needed — jump in for a fast round and keep your momentum rolling.'],
  ['👀 Sprig is checking in', 'A couple of quick exercises right now is the easiest win of your day. Let’s go!']
];
const GOAL_COMPLETE_TOMORROW_COPY = [
  ['✨ Ready for a fresh practice?', 'Yesterday’s words are locked in. Drop in for a fast round and keep your momentum rolling!'],
  ['🌱 Time for a fresh practice!', 'You crushed it last time — keep that winning energy going with a quick vocab workout today.'],
  ['⚡ A fresh practice is waiting for you', 'Your brain is warmed up from yesterday. Jump back in and level up a few more words!']
];
const FOLLOW_UP_COPY = [
  ['👀 Sprig is waiting...', 'Two quick minutes right now keeps your English sharp. Don’t leave your words hanging!', 'habit'],
  ['A moment for your words?', 'Pick up where you left off with a short review.', 'habit'],
  ['🌱 Your words miss you', 'Reviewing right as memories fade is the fastest cheat code for fluency. Take a tiny round now!', 'practice'],
  ['💬 Quick deal?', 'Try recalling one meaning, then decide if you want to keep going.', 'habit'],
  ['⚡ Easy win waiting for you', 'No marathon required — knock out a few quick prompts and walk away feeling sharper.', 'practice'],
  ['✨ Fresh start, zero guilt', 'No catching up required. Jump back in with one easy round whenever you’re ready.', 'fresh']
];

const formatMinutes = mins => { const c = Math.max(0, Math.min(1439, Math.round(mins))); return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`; };
const parseHM = time => normalizeReminderTime(time).split(':').map(Number);
const pickCopy = (pool, date = new Date(), offset = 0) => { const [y, m, d] = localDateKey(date).split('-').map(Number); return pool[(Math.abs(Math.floor(Date.UTC(y, m - 1, d) / DAY_MS)) + offset) % pool.length]; };
const atClockTime = (base, time, dayOffset = 0) => { const [h, m] = parseHM(time), d = new Date(base); if (dayOffset) d.setDate(d.getDate() + dayOffset); d.setHours(h, m, 0, 0); return d; };

export function normalizeReminderTime(value, fallback = '19:00') {
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]), min = Number(m[2]);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59 ? `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` : fallback;
}
export function getNextReminderAt(time, now = new Date()) {
  const next = atClockTime(now, time);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}
export function formatReminderTime(time, locale) { const [h, m] = parseHM(time); return new Date(2000, 0, 1, h, m).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }); }

export function appendStudyMoment(reviewMoments = [], now = new Date()) {
  const valid = (Array.isArray(reviewMoments) ? reviewMoments : []).map(v => new Date(v)).filter(d => !Number.isNaN(d.getTime())), today = localDateKey(now);
  if (!valid.some(d => localDateKey(d) === today)) valid.push(new Date(now));
  return valid.sort((a, b) => b - a).slice(0, 45).map(d => d.toISOString());
}

export function getHabitReminderTime(reviewMoments = [], preferredTime = '19:00', now = new Date()) {
  const cutoff = new Date(now); cutoff.setDate(cutoff.getDate() - 60);
  const uniqueDays = new Map();
  for (const raw of Array.isArray(reviewMoments) ? reviewMoments : []) {
    const m = new Date(raw);
    if (!Number.isNaN(m.getTime()) && m >= cutoff && m <= now) { const k = localDateKey(m); if (!uniqueDays.has(k)) uniqueDays.set(k, m.getHours() * 60 + m.getMinutes()); }
  }
  const weekend = now.getDay() === 0 || now.getDay() === 6;
  const matching = [...uniqueDays.entries()].filter(([day]) => { const wd = new Date(`${day}T12:00:00`).getDay(); return (wd === 0 || wd === 6) === weekend; }).map(([, mins]) => mins);
  const mins = (matching.length >= 3 ? matching : [...uniqueDays.values()]).sort((a, b) => a - b);
  if (mins.length < 3) return normalizeReminderTime(preferredTime);
  const mid = Math.floor(mins.length / 2), median = mins.length % 2 ? mins[mid] : Math.round((mins[mid - 1] + mins[mid]) / 2);
  return formatMinutes(Math.min(MAX_SMART_MIN, Math.max(MIN_SMART_HOUR * 60, Math.round(median / 15) * 15)));
}

function wordPracticeReadyTimestamp(word, now) {
  if (isWordReadyForPractice(word, now)) return now.getTime();
  const s = normalizeWordPracticeStats(word);
  return [Date.parse(word?.nextReviewDate || word?.createdAt || ''), Date.parse(s.lastAnsweredAt) + DAY_MS, Date.parse(s.lastUnaidedRecallAt) + DAY_MS]
    .filter(t => Number.isFinite(t) && t > now.getTime()).sort((a, b) => a - b).find(t => isWordReadyForPractice(word, new Date(t))) ?? Infinity;
}

export function getPracticeReadiness(words = [], now = new Date()) {
  const nowMs = now.getTime(), bySpelling = new Map();
  for (const w of Array.isArray(words) ? words : []) {
    const sp = w?.id && w.word && w.definition ? String(w.word).trim().toLowerCase() : '';
    if (!sp) continue;
    const readyAt = wordPracticeReadyTimestamp(w, now), isWeak = normalizeWordPracticeStats(w).lastAnswerCorrect === false || Number(w.mistakes?.consecutiveFailures || 0) > 0, prev = bySpelling.get(sp);
    if (!prev || readyAt < prev.readyAt) bySpelling.set(sp, { readyAt, isWeak: Boolean(prev?.isWeak || isWeak) });
    else if (isWeak) prev.isWeak = true;
  }
  let readyNowCount = 0, weakReadyCount = 0; const upcoming = [];
  for (const i of bySpelling.values()) {
    if (i.readyAt <= nowMs) { readyNowCount += 1; if (i.isWeak) weakReadyCount += 1; } else if (Number.isFinite(i.readyAt)) upcoming.push(i);
  }
  upcoming.sort((a, b) => a.readyAt - b.readyAt);
  const nextReadyAt = upcoming.length ? new Date(upcoming[0].readyAt) : null;
  const batch = nextReadyAt ? upcoming.filter(i => i.readyAt <= nextReadyAt.getTime() + 3_600_000) : [];
  return { readyNowCount, weakReadyCount, nextReadyAt, nextReadyCount: batch.length ? readyNowCount + batch.length : readyNowCount, nextWeakCount: weakReadyCount + batch.filter(i => i.isWeak).length, totalWords: bySpelling.size };
}

function clampToWakingWindow(targetDate, now = new Date()) {
  const next = new Date(Math.max(targetDate.getTime(), now.getTime() + 900_000));
  const rounded = Math.ceil((next.getHours() * 60 + next.getMinutes()) / 5) * 5;
  next.setHours(0, 0, 0, 0); next.setMinutes(rounded);
  const total = next.getHours() * 60 + next.getMinutes();
  if (total < MIN_SMART_HOUR * 60) next.setHours(MIN_SMART_HOUR, 0, 0, 0);
  else if (total > MAX_SMART_MIN) { next.setDate(next.getDate() + 1); next.setHours(MIN_SMART_HOUR, 30, 0, 0); }
  return { nextAt: next, time: formatMinutes(next.getHours() * 60 + next.getMinutes()) };
}

export function buildPracticeReadyPlan({ enabled = true, practiceWords = [], nextPracticeReadyAt = null, dueCount = 0, reviewsToday = 0, dailyGoal = 20, practiceRoute = 'review', primaryNextAt = null, streakNextAt = null, preferredTime = '19:00', smartTiming = true, reviewMoments = [], now = new Date() } = {}) {
  if (!enabled || (!(Array.isArray(practiceWords) && practiceWords.length) && !nextPracticeReadyAt)) return null;
  const readiness = getPracticeReadiness(practiceWords, now), completed = Math.max(0, Number(reviewsToday || 0));
  const remaining = Math.max(0, Math.max(1, Number(dailyGoal || 20)) - completed), readyNow = Math.max(0, Number(dueCount || 0), readiness.readyNowCount);
  const explicit = nextPracticeReadyAt ? new Date(nextPracticeReadyAt) : readiness.nextReadyAt;
  const hasUpcoming = Boolean(explicit && !Number.isNaN(explicit.getTime()) && explicit.getTime() > now.getTime());
  const primaryToday = Boolean(primaryNextAt && localDateKey(primaryNextAt) === localDateKey(now) && primaryNextAt.getTime() > now.getTime());
  let targetDate = null, isUpcoming = false;
  if (readyNow > 0 && remaining > 0 && !primaryToday) {
    const habitToday = atClockTime(now, smartTiming ? getHabitReminderTime(reviewMoments, preferredTime, now) : normalizeReminderTime(preferredTime));
    targetDate = habitToday.getTime() >= now.getTime() + 900_000 ? habitToday : new Date(now.getTime() + 5_400_000);
    if (localDateKey(clampToWakingWindow(targetDate, now).nextAt) !== localDateKey(now)) { targetDate = hasUpcoming ? explicit : null; isUpcoming = hasUpcoming; }
  } else if (hasUpcoming) {
    targetDate = new Date(explicit); isUpcoming = true;
    if (remaining === 0 && localDateKey(targetDate) === localDateKey(now)) { targetDate.setDate(targetDate.getDate() + 1); targetDate.setHours(MIN_SMART_HOUR, 30, 0, 0); }
  }
  if (!targetDate || targetDate.getTime() - now.getTime() > REMINDER_HORIZON_DAYS * DAY_MS) return null;
  let scheduled = clampToWakingWindow(targetDate, now);
  if (primaryNextAt && Math.abs(scheduled.nextAt.getTime() - primaryNextAt.getTime()) < 2_700_000) {
    const shifted = new Date(primaryNextAt.getTime() + 3_600_000);
    if (localDateKey(shifted) === localDateKey(primaryNextAt) && shifted.getHours() * 60 + shifted.getMinutes() <= MAX_SMART_MIN) scheduled = clampToWakingWindow(shifted, now);
    else return null;
  }
  if (streakNextAt && Math.abs(scheduled.nextAt.getTime() - streakNextAt.getTime()) < 2_700_000) {
    const earlier = new Date(streakNextAt.getTime() - 3_600_000);
    if (earlier.getTime() >= now.getTime() + 900_000 && earlier.getHours() >= MIN_SMART_HOUR) scheduled = clampToWakingWindow(earlier, now);
    else return null;
  }
  const readyCount = Math.max(1, isUpcoming ? (readiness.nextReadyCount || readyNow || 1) : readyNow), weakCount = isUpcoming ? readiness.nextWeakCount : readiness.weakReadyCount;
  const title = weakCount > 0 ? `🔥 Rematch time: ${readyCount} review exercise${readyCount === 1 ? '' : 's'} ready in Practice Mode` : `⚡ ${readyCount} exercise${readyCount === 1 ? ' is' : 's are'} ready in Practice Mode`;
  const body = completed > 0 && remaining > 0 && localDateKey(scheduled.nextAt) === localDateKey(now)
    ? `Your next review is ready. ${remaining} more exercise${remaining === 1 ? '' : 's'} to reach today’s goal.`
    : weakCount > 0 ? 'Words that tripped you up earlier are back for a rematch. Beat them now while they’re fresh!' : 'Your spaced-repetition round just unlocked. Hit it right now while those memories are peaking!';
  return { time: scheduled.time, title, body, route: practiceRoute || 'review', reason: 'practice-ready', summary: `${readyCount} ready in practice`, visual: weakCount > 0 ? NOTIF_STYLE.streak : NOTIF_STYLE.practice, repeat: false, nextAt: scheduled.nextAt, readyCount };
}

export function buildSmartReminderPlan({ preferredTime = '19:00', smartTiming = true, reviewMoments = [], dueCount = 0, courseName = 'Vocabulary', practiceRoute = 'review', reviewsToday = 0, dailyGoal = 20, now = new Date() } = {}) {
  const goal = Math.max(1, Math.round(Number(dailyGoal) || 20)), completed = Math.max(0, Number(reviewsToday || 0)), due = Math.max(0, Number(dueCount || 0)), remaining = Math.max(0, goal - completed);
  const time = smartTiming ? getHabitReminderTime(reviewMoments, preferredTime, now) : normalizeReminderTime(preferredTime);
  const nextAt = completed > 0 ? atClockTime(now, time, 1) : getNextReminderAt(time, now);
  const [pool, reason, summary, visual] = completed > 0
    ? [GOAL_COMPLETE_TOMORROW_COPY, remaining === 0 ? 'goal-complete' : 'studied-today', remaining === 0 ? 'goal complete' : 'practice started', NOTIF_STYLE.fresh]
    : due > 0 ? [DUE_REVIEW_COPY, 'due-review', `${due} due`, NOTIF_STYLE.practice] : [KEEP_LEARNING_COPY, 'keep-learning', `${remaining} goal step${remaining === 1 ? '' : 's'} left`, NOTIF_STYLE.habit];
  const [title, body] = pickCopy(pool, nextAt);
  return { time, title: `${courseName}: ${title}`, body, route: practiceRoute, reason, summary, visual, repeat: false, nextAt };
}

export function getStreakReminderTime(primaryTime = '19:00') {
  const [h, m] = parseHM(primaryTime), primaryMin = h * 60 + m;
  return primaryMin >= MAX_STREAK_MIN ? '' : formatMinutes(Math.min(MAX_STREAK_MIN, Math.max(MIN_STREAK_MIN, primaryMin + 90)));
}

export function buildStreakMaintenancePlan({ enabled = true, primaryTime = '19:00', streakSafeToday = false, reviewsToday = 0, dailyGoal = 20, streak = 0, bankedFreezes = 0, now = new Date() } = {}) {
  const activeStreak = Math.max(0, Number(streak || 0)), completed = Math.max(0, Number(reviewsToday || 0)), goal = streakTarget(dailyGoal), goalReached = streakSafeToday || completed >= goal;
  if (!enabled || !activeStreak) return null;
  const baseTime = getStreakReminderTime(primaryTime);
  let time = baseTime, nextAt = null, finalCall = false;
  if (goalReached) { time = baseTime || formatMinutes(FINAL_RESCUE_MIN); finalCall = !baseTime; nextAt = atClockTime(now, time, 1); }
  else {
    if (baseTime) { const c = atClockTime(now, baseTime); if (c.getTime() > now.getTime()) nextAt = c; }
    if (!nextAt) {
      const nowMin = now.getHours() * 60 + now.getMinutes();
      if (nowMin >= LAST_RESCUE_MIN) return null;
      time = formatMinutes(nowMin >= FINAL_RESCUE_MIN ? nowMin + 1 : Math.min(FINAL_RESCUE_MIN, Math.max(MAX_STREAK_MIN, Math.ceil((nowMin + 15) / 15) * 15)));
      nextAt = atClockTime(now, time); if (nextAt.getTime() <= now.getTime()) return null; finalCall = true;
    }
  }
  const remaining = goalReached ? goal : goal - completed, exercises = `${remaining} ${completed > 0 && !goalReached ? 'more ' : ''}exercise${remaining === 1 ? '' : 's'}`;
  const detail = bankedFreezes > 0 ? 'Your saved freeze will stay available.' : STREAK_MILESTONES.has(activeStreak + 1) ? `Your ${activeStreak + 1}-day milestone is within reach.` : '';
  return {
    time, title: finalCall ? `🚨 Final call: protect your ${activeStreak}-day streak!` : `🔥 Sprig says: save your ${activeStreak}-day streak!`,
    body: `${finalCall ? 'Midnight is close.' : 'A quick round is ready.'} Finish ${exercises} before midnight.${detail ? ` ${detail}` : ''}`,
    route: 'quick', reason: 'streak-maintenance', summary: finalCall ? `${activeStreak}-day final call` : `${activeStreak}-day streak safeguard`,
    visual: finalCall ? NOTIF_STYLE.finalCall : { ...NOTIF_STYLE.streak, summaryText: `🔥 ${activeStreak}-day streak` }, repeat: false, finalCall, nextAt
  };
}

export function buildReminderSchedule(options = {}) {
  const now = options.now ? new Date(options.now) : new Date(), route = options.practiceRoute || 'review';
  const effectiveDueCount = Math.max(Number(options.dueCount || 0), getPracticeReadiness(options.practiceWords, now).readyNowCount);
  const plan = buildSmartReminderPlan({ ...options, dueCount: effectiveDueCount, now }), todayPrimaryTime = plan.time;
  if (localDateKey(plan.nextAt) !== localDateKey(now) && options.smartTiming !== false) { plan.time = getHabitReminderTime(options.reviewMoments, options.preferredTime, plan.nextAt); plan.nextAt = atClockTime(plan.nextAt, plan.time); }
  const followUps = Array.from({ length: REMINDER_HORIZON_DAYS - 1 }, (_, i) => {
    const dayDate = new Date(plan.nextAt); dayDate.setDate(dayDate.getDate() + i + 1);
    const time = options.smartTiming === false ? normalizeReminderTime(options.preferredTime || '19:00') : getHabitReminderTime(options.reviewMoments, options.preferredTime, dayDate);
    const [title, body, styleKey] = FOLLOW_UP_COPY[Math.min(i, FOLLOW_UP_COPY.length - 1)];
    return { time, nextAt: atClockTime(dayDate, time), repeat: false, title, body, visual: NOTIF_STYLE[styleKey], route, reason: 'habit-follow-up' };
  });
  const streakPlan = buildStreakMaintenancePlan({ enabled: options.streakReminderEnabled !== false, primaryTime: options.streakSafeToday || options.reviewsToday >= streakTarget(options.dailyGoal) ? plan.time : todayPrimaryTime, reviewsToday: options.reviewsToday, dailyGoal: options.dailyGoal, streak: options.streak, streakSafeToday: options.streakSafeToday, bankedFreezes: options.bankedFreezes, now });
  if (streakPlan && route === 'dashboard') streakPlan.route = route;
  const practiceReadyPlan = buildPracticeReadyPlan({ enabled: options.practiceReadyReminderEnabled !== false, practiceWords: options.practiceWords, nextPracticeReadyAt: options.nextPracticeReadyAt, dueCount: effectiveDueCount, reviewsToday: options.reviewsToday, dailyGoal: options.dailyGoal, courseName: options.courseName || 'Vocabulary', practiceRoute: route, primaryNextAt: plan.nextAt, streakNextAt: streakPlan?.nextAt || null, preferredTime: options.preferredTime, smartTiming: options.smartTiming !== false, reviewMoments: options.reviewMoments, now });
  return { ...plan, followUps, streakPlan, practiceReadyPlan };
}

function buildNotification(id, item, extra, schedule) {
  const v = item.visual || NOTIF_STYLE.habit;
  return { id, channelId: REMINDER_CHANNEL_ID, title: item.title, body: item.body, largeBody: item.body, summaryText: v.summaryText, largeIcon: v.largeIcon, iconColor: v.iconColor, actionTypeId: REMINDER_ACTION_TYPE_ID, ...(schedule ? { schedule } : {}), autoCancel: true, extra };
}

export function reminderNotifications(plan, streakPlan = plan?.streakPlan ?? null, practiceReadyPlan = plan?.practiceReadyPlan ?? null) {
  const candidates = [...(practiceReadyPlan ? [practiceReadyPlan] : []), plan, ...(plan.followUps || [])].sort((a, b) => (a.nextAt || getNextReminderAt(a.time)).getTime() - (b.nextAt || getNextReminderAt(b.time)).getTime());
  const list = candidates.slice(0, REMINDER_HORIZON_DAYS).map((item, i) => {
    const [hour, minute] = parseHM(item.time);
    return buildNotification(DAILY_REMINDER_ID + i * 10, item, { route: item.route, reason: item.reason }, item.repeat ? { on: { hour, minute }, allowWhileIdle: true } : { at: item.nextAt || getNextReminderAt(item.time), allowWhileIdle: true });
  });
  if (streakPlan) {
    const at = streakPlan.nextAt || getNextReminderAt(streakPlan.time);
    list.push(buildNotification(STREAK_REMINDER_ID, { ...streakPlan, visual: streakPlan.visual || NOTIF_STYLE.streak }, { route: streakPlan.route, reason: streakPlan.reason, dueDate: localDateKey(at) }, { at, allowWhileIdle: true }));
  }
  return list;
}

const reminderIds = () => [DAILY_REMINDER_ID, STREAK_REMINDER_ID, ...Array.from({ length: REMINDER_HORIZON_DAYS - 1 }, (_, i) => DAILY_REMINDER_ID + (i + 1) * 10)].map(id => ({ id }));
export const supportsReminders = (target = globalThis) => target.Capacitor?.getPlatform?.() === 'android';
const getNativeNotifications = (target = globalThis) => { const c = target.Capacitor; return c?.getPlatform?.() === 'android' ? (c.Plugins?.LocalNotifications || (typeof c.registerPlugin === 'function' ? c.registerPlugin('LocalNotifications') : null)) : null; };

let notificationQueue = Promise.resolve();
const serializeNotifications = action => { const res = notificationQueue.then(action); notificationQueue = res.catch(() => {}); return res; };
const withNativePlugin = (action, fallback) => { const p = getNativeNotifications(); return p ? serializeNotifications(() => action(p)) : fallback(); };
const readOpenedStreakReminder = () => { try { return globalThis.localStorage?.getItem(STREAK_OPENED_KEY); } catch { return null; } };

async function prepareNativeReminders(plugin, requestPermission = false) {
  let perm = await plugin.checkPermissions();
  if (perm.display !== 'granted' && requestPermission) perm = await plugin.requestPermissions();
  if (perm.display !== 'granted' || (plugin.areEnabled && !(await plugin.areEnabled()).value)) return { status: 'permission-required', platform: 'native' };
  let channels = [];
  try {
    await plugin.createChannel?.({ id: REMINDER_CHANNEL_ID, name: 'Practice reminders', description: 'Daily vocabulary practice and streak protection', importance: 4, visibility: 1, vibration: true });
    channels = plugin.listChannels ? (await plugin.listChannels()).channels : [];
  } catch (err) { if (err.code !== 'UNAVAILABLE') throw err; }
  if (channels.some(c => c.id === REMINDER_CHANNEL_ID && c.importance === 0)) return { status: 'channel-blocked', platform: 'native' };
  try { await plugin.registerActionTypes?.({ types: [{ id: REMINDER_ACTION_TYPE_ID, actions: [{ id: 'practice-now', title: 'Practice now', foreground: true }] }] }); } catch { /* older shells */ }
  const exact = plugin.checkExactNotificationSetting ? await plugin.checkExactNotificationSetting() : {};
  return { status: 'ready', platform: 'native', exactAlarm: exact.exact_alarm || 'denied' };
}

async function scheduleNative(plugin, plan, streakPlan, practiceReadyPlan, requestPermission) {
  const readiness = await prepareNativeReminders(plugin, requestPermission);
  if (readiness.status !== 'ready') return readiness;
  const notifications = reminderNotifications(plan, streakPlan, practiceReadyPlan).map(n => ({ ...n, isExactNotification: readiness.exactAlarm === 'granted' }));
  const streak = notifications.find(n => n.id === STREAK_REMINDER_ID), now = new Date();
  const prev = streak && plugin.getPending ? (await plugin.getPending()).notifications.find(n => n.id === STREAK_REMINDER_ID) : null;
  const prevAt = prev?.schedule?.at ? new Date(prev.schedule.at) : null, nextStreakAt = streak?.schedule.at;
  const sameDate = prevAt && Number.isFinite(prevAt.getTime()) && localDateKey(prevAt) === localDateKey(nextStreakAt);
  const keepStreak = (nextStreakAt && localDateKey(nextStreakAt) === localDateKey(now) && readOpenedStreakReminder() === localDateKey(now)) || (sameDate && prevAt <= now);
  if (sameDate && prevAt > now && prevAt < nextStreakAt) streak.schedule.at = prevAt;
  const keepFilter = item => !keepStreak || item.id !== STREAK_REMINDER_ID, replaced = reminderIds().filter(keepFilter), queued = notifications.filter(keepFilter);
  await plugin.cancel({ notifications: replaced });
  await plugin.removeDeliveredNotifications?.({ notifications: replaced });
  const scheduled = await plugin.schedule({ notifications: queued });
  if (plugin.getPending) {
    const ids = new Set((await plugin.getPending()).notifications.map(n => n.id));
    if (queued.some(n => !ids.has(n.id))) throw new Error('Android did not save every reminder. Try saving your routine again.');
  }
  return { status: 'scheduled', platform: 'native', exactAlarm: scheduled?.warning ? 'denied' : readiness.exactAlarm, nextAt: plan.nextAt || getNextReminderAt(plan.time), streakNextAt: keepStreak ? null : streak?.schedule.at || null, practiceReadyNextAt: practiceReadyPlan?.nextAt || null };
}

export const getReminderStatus = () => withNativePlugin(async plugin => {
  const ready = await prepareNativeReminders(plugin);
  if (ready.status !== 'ready') return ready;
  const pending = plugin.getPending ? (await plugin.getPending()).notifications : [], ids = new Set(reminderIds().map(i => i.id));
  return { ...ready, pendingCount: pending.filter(i => ids.has(i.id)).length };
}, () => ({ status: supportsReminders() ? 'unavailable' : 'android-only' }));

export const sendTestReminder = ({ delaySeconds = 0 } = {}) => withNativePlugin(async plugin => {
  const ready = await prepareNativeReminders(plugin, true);
  if (ready.status !== 'ready') return ready;
  const delayed = delaySeconds > 0;
  const notif = {
    ...buildNotification(TEST_REMINDER_ID, {
      title: delayed ? '🌱 Sprig’s background reminder arrived!' : '🔥 Test alert from Sprig',
      body: delayed ? 'Sprig made it through in the background! Tap to jump straight into a 2-minute workout.' : 'A quick round is ready. When your streak is at risk, this alert will tell you how many exercises are left before midnight.',
      visual: delayed ? { largeIcon: 'notif_sprig_celebrate', iconColor: '#22A447', summaryText: '⚡ Background check' } : { largeIcon: 'notif_sprig_reminder', iconColor: '#FF9600', summaryText: '🌱 KeepVocab alerts' }
    }, { route: 'review', reason: 'delivery-test' }, delayed ? { at: new Date(Date.now() + delaySeconds * 1000), allowWhileIdle: true } : null),
    isExactNotification: delayed && ready.exactAlarm === 'granted'
  };
  const scheduled = await plugin.schedule({ notifications: [notif] });
  if (delayed && plugin.getPending) {
    if (!(await plugin.getPending()).notifications.some(i => i.id === TEST_REMINDER_ID)) throw new Error('Android did not save the background test. Try again.');
  } else if (!delayed && plugin.getDeliveredNotifications) {
    let delivered = await plugin.getDeliveredNotifications();
    for (let i = 0; i < 5 && !delivered.notifications.some(n => n.id === TEST_REMINDER_ID); i++) { await new Promise(r => setTimeout(r, 100)); delivered = await plugin.getDeliveredNotifications(); }
    if (!delivered.notifications.some(n => n.id === TEST_REMINDER_ID)) throw new Error('Android did not display the test notification. Check notification settings.');
  }
  return { status: delayed ? 'test-scheduled' : 'test-sent', platform: 'native', exactAlarm: scheduled?.warning ? 'denied' : ready.exactAlarm };
}, () => ({ status: supportsReminders() ? 'unavailable' : 'android-only' }));

export async function openReminderSettings({ exactAlarms = false } = {}) {
  if (exactAlarms) return getNativeNotifications()?.changeExactNotificationSetting?.();
  const settings = globalThis.Capacitor?.Plugins?.ReminderSettings;
  if (!settings?.openNotificationSettings) throw new Error('Open Android Settings → Apps → KeepVocab → Notifications.');
  return settings.openNotificationSettings();
}

export async function scheduleDailyReminder({ time = '19:00', title = 'A few words keep your streak growing', body = 'Your five-minute review is ready.', route = 'review', repeat = true, nextAt = null, reason = 'daily-reminder', streakPlan = null, practiceReadyPlan = null, followUps = [], requestPermission = false } = {}) {
  const plan = { time: normalizeReminderTime(time), title, body, route, repeat, reason, nextAt, followUps, streakPlan, practiceReadyPlan };
  return withNativePlugin(
    plugin => scheduleNative(plugin, plan, streakPlan, practiceReadyPlan, requestPermission),
    () => (supportsReminders() ? { status: 'unavailable', platform: 'native', nextAt: null } : { status: 'android-only', platform: 'web', nextAt: null, streakNextAt: null, practiceReadyNextAt: null })
  );
}

export async function setupReminderNavigation(target = globalThis) {
  const plugin = getNativeNotifications(target);
  if (!plugin?.addListener) return false;
  await plugin.addListener('localNotificationActionPerformed', event => {
    const { id, extra } = event?.notification || {};
    if (id === STREAK_REMINDER_ID) { try { target.localStorage?.setItem(STREAK_OPENED_KEY, extra?.dueDate || localDateKey()); } catch { /* ignore */ } }
    if (VALID_ROUTES.has(extra?.route)) { if (target.location) target.location.hash = extra.route; target.focus?.(); }
  });
  return true;
}

export async function cancelDailyReminder() {
  await withNativePlugin(async plugin => { await plugin.cancel({ notifications: reminderIds() }); await plugin.removeDeliveredNotifications?.({ notifications: reminderIds() }); }, () => {});
}
