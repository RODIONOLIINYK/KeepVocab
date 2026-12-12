import { localDateKey } from '../utils/dates.js';

export const MAX_STREAK_FREEZES = 2;
export const STREAK_MILESTONES = Object.freeze([3, 7, 14, 21, 30, 50, 75, 100, 180, 365]);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const posInt = (v, min = 0) => Math.max(min, Math.round(Number(v) || 0));
const goalOf = (v, fb = 20) => Math.max(1, Math.round(Number(v) || fb));
const localNoon = (d = new Date()) => { const s = d instanceof Date ? d : new Date(d); return new Date(s.getFullYear(), s.getMonth(), s.getDate(), 12); };
const shiftDate = (d, delta) => { const s = localNoon(d); s.setDate(s.getDate() + delta); return s; };
const dateFromKey = key => { if (!DATE_KEY_RE.test(String(key || ''))) return null; const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d, 12); };

export const normalizedDateList = dates => [...new Set((Array.isArray(dates) ? dates : []).map(v => String(v || '').trim()).filter(v => DATE_KEY_RE.test(v)))].sort((a, b) => a.localeCompare(b));
export const normalizedActivity = act => Object.fromEntries(Object.entries(act && typeof act === 'object' ? act : {}).filter(([d, c]) => DATE_KEY_RE.test(d) && Number(c) > 0).sort(([a], [b]) => b.localeCompare(a)).map(([d, c]) => [d, posInt(c)]));

export function activityByDevice(settings) {
  const saved = settings?.exerciseActivityByDevice;
  if (saved && typeof saved === 'object' && Object.keys(saved).length) return Object.fromEntries(Object.entries(saved).map(([id, a]) => [String(id), normalizedActivity(a)]));
  const legacy = normalizedActivity(settings?.reviewActivity);
  return Object.keys(legacy).length ? { legacy } : {};
}

export function mergeActivityByDevice(localSettings, remoteSettings) {
  const merged = activityByDevice(localSettings);
  for (const [id, remote] of Object.entries(activityByDevice(remoteSettings))) {
    const local = merged[id] || {}, dates = [...new Set([...Object.keys(local), ...Object.keys(remote)])];
    merged[id] = normalizedActivity(Object.fromEntries(dates.map(d => [d, Math.max(Number(local[d] || 0), Number(remote[d] || 0))])));
  }
  return merged;
}

export function aggregateActivity(shards) {
  const totals = {};
  for (const act of Object.values(shards || {})) for (const [d, c] of Object.entries(act || {})) totals[d] = Number(totals[d] || 0) + Number(c || 0);
  return normalizedActivity(totals);
}

// Keep each day's requirement independent of later edits to the exercise goal.
// Older profiles used the full daily goal, so preserve that rule for unmarked history.
export const streakTarget = goal => Math.min(3, goalOf(goal));

export function mergeStreakTargets(...sources) {
  const targets = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(source || {})) {
      if (DATE_KEY_RE.test(key) && Number.isInteger(value) && value > 0) {
        targets[key] = Math.min(targets[key] ?? Infinity, value);
      }
    }
  }
  return targets;
}

export function targetsForToday(profile, now = new Date()) {
  const key = localDateKey(now), saved = profile.streakTargets || {};
  const target = Math.min(saved[key] || Infinity, streakTarget(profile.dailyGoal));
  return saved[key] === target ? saved : { ...saved, [key]: target };
}

export function streakFromActivity(activity, now = new Date(), freezeDates = [], dailyGoal = 1, targets = {}) {
  const threshold = goalOf(dailyGoal, 1), freezeSet = new Set(normalizedDateList(freezeDates));
  const earned = key => Number(activity?.[key]) >= (targets[key] || threshold);
  let cursor = localNoon(now), streak = 0;
  if (!earned(localDateKey(now))) {
    const yest = shiftDate(now, -1), yKey = localDateKey(yest);
    if (!earned(yKey) && !freezeSet.has(yKey)) return 0;
    cursor = yest;
  }
  while (true) {
    const key = localDateKey(cursor);
    if (earned(key)) streak += 1;
    else if (!freezeSet.has(key)) break;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export function longestStreakFromActivity(activity = {}, freezeDates = [], storedBest = 0, dailyGoal = 1, targets = {}) {
  const threshold = goalOf(dailyGoal, 1), freezeSet = new Set(normalizedDateList(freezeDates));
  const activeDates = Object.entries(activity && typeof activity === 'object' ? activity : []).filter(([d, c]) => DATE_KEY_RE.test(d) && Number(c) >= (targets[d] || threshold)).map(([d]) => d);
  const activeSet = new Set(activeDates), timeline = [...new Set([...activeDates, ...freezeSet])].sort((a, b) => a.localeCompare(b));
  let best = posInt(storedBest), cur = 0, prev = null;
  for (const key of timeline) {
    const parsed = dateFromKey(key); if (!parsed) continue;
    if (prev && localDateKey(shiftDate(prev, 1)) !== key) cur = 0;
    if (activeSet.has(key) && ++cur > best) best = cur;
    prev = parsed;
  }
  return best;
}

export const bankedStreakFreezes = (awards = [], used = []) => Math.max(0, Math.min(MAX_STREAK_FREEZES, normalizedDateList(awards).length - normalizedDateList(used).length));
export const isFreezeAwardStreak = s => { const v = Math.max(0, Math.floor(Number(s) || 0)); return v === 3 || (v >= 7 && v % 7 === 0); };
export function shouldAwardStreakFreeze(streak, todayKey, awards = [], used = []) {
  if (!isFreezeAwardStreak(streak) || !DATE_KEY_RE.test(String(todayKey || ''))) return false;
  const norm = normalizedDateList(awards);
  return !norm.includes(todayKey) && bankedStreakFreezes(norm, used) < MAX_STREAK_FREEZES;
}
export const nextFreezeMilestone = (streak, banked = 0) => (banked >= MAX_STREAK_FREEZES ? null : Math.max(0, Math.floor(Number(streak) || 0)) < 3 ? 3 : (Math.floor(Math.max(0, Number(streak) || 0) / 7) + 1) * 7);

export function autoApplyStreakFreezes(profile = {}, now = new Date()) {
  const activity = profile?.reviewActivity || {}, goal = goalOf(profile?.dailyGoal);
  const awards = normalizedDateList(profile?.streakFreezeAwards), used = normalizedDateList(profile?.streakFreezeDates), usedSet = new Set(used);
  const noop = { appliedDates: [], streakFreezeDates: used, changed: false }, banked = bankedStreakFreezes(awards, used);
  const targets = targetsForToday(profile, now);
  const covered = k => Number(activity[k]) >= (targets[k] || goal) || usedSet.has(k);
  if (banked <= 0 || covered(localDateKey(now)) || covered(localDateKey(shiftDate(now, -1)))) return noop;
  const gapDates = [];
  for (let i = 1; i <= banked; i++) { const k = localDateKey(shiftDate(now, -i)); if (covered(k)) break; gapDates.push(k); }
  if (!gapDates.length) return noop;
  const anchor = shiftDate(now, -(gapDates.length + 1));
  if (!covered(localDateKey(anchor)) || streakFromActivity(activity, anchor, used, goal, targets) <= 0) return noop;
  const appliedDates = [...gapDates].reverse(), nextUsed = normalizedDateList([...used, ...appliedDates]);
  return { appliedDates, streakFreezeDates: nextUsed, changed: nextUsed.length !== used.length };
}

export const isStreakMilestone = s => { const v = Math.max(0, Math.floor(Number(s) || 0)); return STREAK_MILESTONES.includes(v) || (v > 365 && v % 100 === 0); };

export function nextStreakMilestone(streak) {
  const v = Math.max(0, Math.floor(Number(streak) || 0));
  const target = STREAK_MILESTONES.find(x => x > v) || (Math.floor(v / 100) + 1) * 100, previous = [...STREAK_MILESTONES].reverse().find(x => x <= v) || 0;
  return { target, previous, remaining: Math.max(1, target - v), progressPercent: Math.min(100, Math.max(0, Math.round((v - previous) / Math.max(1, target - previous) * 100))) };
}

export function buildStreakWindow(activity = {}, freezeDates = [], { days = 7, dailyGoal = 20, now = new Date(), streak = null, targets = {} } = {}) {
  const count = Math.max(1, Math.min(90, Math.floor(Number(days) || 7))), goal = goalOf(dailyGoal);
  const freezeSet = new Set(normalizedDateList(freezeDates)), todayKey = localDateKey(now);
  const activeStreak = streak == null ? streakFromActivity(activity, now, freezeDates, goal, targets) : Math.max(0, Number(streak) || 0);
  return Array.from({ length: count }, (_, i) => {
    const date = shiftDate(now, -(count - 1 - i)), key = localDateKey(date), exercises = posInt(activity?.[key]);
    const isToday = key === todayKey, isStreakDay = exercises >= (targets[key] || goal), isGoalReached = isStreakDay && exercises >= goal, isFrozen = !isStreakDay && freezeSet.has(key);
    const status = isGoalReached ? 'goal' : isStreakDay ? 'streak' : isFrozen ? 'frozen' : isToday && activeStreak > 0 ? 'at-risk' : exercises > 0 ? 'done' : isToday ? 'today' : 'missed';
    const intensity = !exercises ? 0 : isGoalReached ? 4 : exercises >= Math.ceil(goal * 0.6) ? 3 : exercises >= Math.ceil(goal * 0.25) ? 2 : 1;
    const weekdayLabel = date.toLocaleDateString(undefined, { weekday: 'short' });
    return { dateKey: key, weekdayLabel, weekdayShort: weekdayLabel.slice(0, 2), weekdayNarrow: weekdayLabel.slice(0, 1), dayNumber: date.getDate(), count: exercises, isToday, isFrozen, isGoalReached, isStreakDay, status, intensity };
  });
}

export function currentStudyStats(profile = {}, now = new Date()) {
  const activity = profile.reviewActivity || {}, goal = goalOf(profile.dailyGoal), freezeDates = normalizedDateList(profile.streakFreezeDates);
  const targets = targetsForToday(profile, now);
  const today = localDateKey(now), hasAct = Object.keys(activity).length > 0;
  const legacyActive = [today, localDateKey(shiftDate(now, -1))].includes(profile.lastReviewDate);
  const dailyStreak = hasAct ? streakFromActivity(activity, now, freezeDates, goal, targets) : legacyActive ? Math.max(0, Number(profile.dailyStreak) || 0) : 0;
  return { dailyStreak, longestStreak: Math.max(dailyStreak, longestStreakFromActivity(activity, freezeDates, profile.longestStreak, goal, targets)), reviewsToday: hasAct ? Number(activity[today] || 0) : profile.reviewsDate === today ? Number(profile.reviewsToday || 0) : 0, reviewsDate: today };
}

export function getStreakSummary(profile = {}, now = new Date()) {
  const activity = profile?.reviewActivity || {}, freezeDates = normalizedDateList(profile?.streakFreezeDates), stats = currentStudyStats(profile, now);
  const currentStreak = stats.dailyStreak, longestStreak = Math.max(currentStreak, stats.longestStreak || 0), dailyGoal = goalOf(profile?.dailyGoal);
  const reviewsToday = stats.reviewsToday, goalReachedToday = reviewsToday >= dailyGoal, bankedFreezes = bankedStreakFreezes(normalizedDateList(profile?.streakFreezeAwards), freezeDates);
  const milestone = nextStreakMilestone(currentStreak);
  const targets = targetsForToday(profile, now), target = targets[localDateKey(now)];
  const streakRemaining = Math.max(0, target - reviewsToday);
  const monthWindow = buildStreakWindow(activity, freezeDates, { days: 28, dailyGoal, now, streak: currentStreak, targets });
  const weekWindow = monthWindow.slice(-7);
  return {
    currentStreak, longestStreak, dailyGoal, reviewsToday, practicedToday: reviewsToday > 0, goalReachedToday,
    streakTarget: target, streakRemaining, streakSafeToday: !streakRemaining, atRisk: currentStreak > 0 && streakRemaining > 0,
    activeDaysLast7: weekWindow.filter(day => day.count > 0).length,
    bankedFreezes, maxFreezes: MAX_STREAK_FREEZES, freezeDates, protectedYesterday: weekWindow.at(-2).isFrozen,
    nextMilestone: milestone.target, daysToMilestone: milestone.remaining, milestoneProgressPercent: milestone.progressPercent,
    nextFreezeAtStreak: nextFreezeMilestone(currentStreak, bankedFreezes), achievedMilestones: STREAK_MILESTONES.filter(x => Math.max(currentStreak, longestStreak) >= x),
    activeDaysLast28: monthWindow.filter(d => d.count > 0).length, weekWindow, monthWindow
  };
}
