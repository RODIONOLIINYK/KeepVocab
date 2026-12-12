import { calibratedRecallProbability, memoryContextFeatures, rawFsrsRetrievability, readFsrsConfig } from './srsEngine.js?v=18908';
import { DAILY_EVALUATION_HOUR, getNextStudyDayStart, getStudyDayStart, localDateKey, studyDayKey } from '../utils/dates.js';
import { shuffleItems as shuffle } from '../utils/collections.js';

const DAY_MS = 86_400_000, DEFAULT_PRIORITY_SHARE = 0.3;
const count = v => Math.max(0, Math.round(Number(v) || 0));
const ts = v => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };
const latestTs = (...vals) => { const m = Math.max(0, ...vals.map(ts)); return m ? new Date(m).toISOString() : ''; };
const spellingOf = w => String(w?.word || '').trim().toLowerCase();
const isValidWord = w => Boolean(w?.id && w.word && w.definition);
const normMode = v => { const c = v && typeof v === 'object' ? v : {}; return { selections: count(c.selections), attempts: count(c.attempts), recalled: count(c.recalled), missed: count(c.missed), lastSelectedAt: String(c.lastSelectedAt || ''), lastAnsweredAt: String(c.lastAnsweredAt || '') }; };
const normMistakes = w => { const c = w?.mistakes && typeof w.mistakes === 'object' ? w.mistakes : {}; return { consecutiveFailures: count(c.consecutiveFailures), recentFailures: Array.isArray(c.recentFailures) ? c.recentFailures.slice(-20) : [] }; };

export const getActivePracticeWords = p => p.getWordsByMonthYear(p.getActiveNotebook().replace(/ Vocabulary$/, '')).filter(isValidWord);
export const getScheduledPracticeWords = p => getActivePracticeWords(p);

export function buildWordChoices(target, words, limit = 4, label = 'word') {
  const seen = new Set([String(target[label]).trim().toLowerCase()]);
  const alts = shuffle(words.filter(w => w.id !== target.id)).filter(w => { const k = String(w[label] || '').trim().toLowerCase(); return seen.has(k) ? false : (seen.add(k), true); });
  return shuffle([target, ...alts.slice(0, Math.max(0, limit - 1))]);
}
export function stableWordChoices(state, target, words, limit = 4) {
  if (state.targetId !== target.id) { state.targetId = target.id; state.options = buildWordChoices(target, words, limit); }
  return state.options;
}

export function normalizeWordPracticeStats(word) {
  const has = Boolean(word?.practiceStats && typeof word.practiceStats === 'object'), c = has ? word.practiceStats : {};
  const legacyAttempts = count(word?.srs?.repetitions || (word?.lastReviewedAt ? Math.max(1, count(word.box) - 1) : 0)), legacyMissed = count(word?.mistakes?.incorrectAttempts);
  const attempts = has ? count(c.attempts) : Math.max(legacyAttempts, legacyMissed), missed = has ? count(c.missed) : Math.min(attempts, legacyMissed), recalled = has ? count(c.recalled) : Math.max(0, attempts - missed);
  const byMode = c.byMode && typeof c.byMode === 'object' ? Object.fromEntries(Object.entries(c.byMode).map(([m, v]) => [String(m), normMode(v)])) : {};
  const last = word?.lastExerciseResult, recent = Array.isArray(c.recentResults) ? c.recentResults.slice(-20) : [];
  const lastUnaided = last?.correct && last.producedUnaided && !last.hintsUsed && last.recallType && last.recallType !== 'recognition';
  return {
    version: 2, attempts, recalled, missed, legacySuccessfulReviews: Number(c.version) >= 2 ? count(c.legacySuccessfulReviews) : recalled,
    consecutiveCorrect: count(c.consecutiveCorrect), consecutiveMisses: count(c.consecutiveMisses), selections: count(c.selections),
    lastSelectedAt: String(c.lastSelectedAt || ''), lastAnsweredAt: String(latestTs(c.lastAnsweredAt, last?.occurredAt, word?.lastReviewedAt)),
    lastCorrectAt: latestTs(c.lastCorrectAt, last?.correct ? last.occurredAt : ''), lastMissedAt: latestTs(c.lastMissedAt, last?.correct === false ? last.occurredAt : ''),
    lastAnswerCorrect: typeof c.lastAnswerCorrect === 'boolean' ? c.lastAnswerCorrect : typeof last?.correct === 'boolean' ? last.correct : word?.srs?.lastRating ? word.srs.lastRating !== 'again' : null,
    recallAttempts: count(c.recallAttempts), unaidedRecalled: count(c.unaidedRecalled), successfulRecallDays: count(c.successfulRecallDays),
    lastUnaidedRecallAt: latestTs(c.lastUnaidedRecallAt, lastUnaided ? last.occurredAt : '', ...recent.filter(r => r.correct && r.unaided && r.recallType !== 'recognition').map(r => r.occurredAt)),
    recognitionCorrect: count(c.recognitionCorrect), assistedCorrect: count(c.assistedCorrect), hintsUsed: count(c.hintsUsed),
    timedRecallCount: count(c.timedRecallCount), recallTimeTotalMs: count(c.recallTimeTotalMs), recentResults: recent, byMode
  };
}

export function updateWordPracticeStats(word, r) {
  const cur = normalizeWordPracticeStats(word), type = String(r.exerciseType || 'unknown');
  const mode = type.startsWith('daily-') ? 'practice' : ({ 'context-cloze': 'context', 'ai-speaking': 'speaking' })[type] || type;
  const ms = normMode(cur.byMode[mode]), ok = Boolean(r.correct), isRecall = r.recallType !== 'recognition';
  const unaided = ok && isRecall && r.producedUnaided && !r.hintsUsed, latest = ts(r.occurredAt) >= ts(cur.lastAnsweredAt);
  const newDay = unaided && (!ts(cur.lastUnaidedRecallAt) || localDateKey(new Date(cur.lastUnaidedRecallAt)) < localDateKey(new Date(r.occurredAt)));
  const timed = unaided && Number.isFinite(r.responseTimeMs);
  return {
    ...cur, attempts: cur.attempts + 1, recalled: cur.recalled + (ok ? 1 : 0), missed: cur.missed + (ok ? 0 : 1),
    consecutiveCorrect: latest ? (ok ? cur.consecutiveCorrect + 1 : 0) : cur.consecutiveCorrect,
    consecutiveMisses: latest ? (ok ? 0 : cur.consecutiveMisses + 1) : cur.consecutiveMisses,
    lastAnsweredAt: latestTs(cur.lastAnsweredAt, r.occurredAt),
    lastCorrectAt: ok ? latestTs(cur.lastCorrectAt, r.occurredAt) : cur.lastCorrectAt,
    lastMissedAt: ok ? cur.lastMissedAt : latestTs(cur.lastMissedAt, r.occurredAt),
    lastAnswerCorrect: latest ? ok : cur.lastAnswerCorrect,
    recallAttempts: cur.recallAttempts + (isRecall ? 1 : 0), unaidedRecalled: cur.unaidedRecalled + (unaided ? 1 : 0),
    successfulRecallDays: cur.successfulRecallDays + (newDay ? 1 : 0),
    lastUnaidedRecallAt: unaided ? latestTs(cur.lastUnaidedRecallAt, r.occurredAt) : cur.lastUnaidedRecallAt,
    recognitionCorrect: cur.recognitionCorrect + (ok && !isRecall ? 1 : 0), assistedCorrect: cur.assistedCorrect + (ok && isRecall && !unaided ? 1 : 0),
    hintsUsed: cur.hintsUsed + count(r.hintsUsed), timedRecallCount: cur.timedRecallCount + (timed ? 1 : 0), recallTimeTotalMs: cur.recallTimeTotalMs + (timed ? count(r.responseTimeMs) : 0),
    recentResults: [...cur.recentResults, { correct: ok, unaided: Boolean(unaided), recallType: r.recallType, hintsUsed: count(r.hintsUsed), responseTimeMs: r.responseTimeMs, occurredAt: r.occurredAt }].sort((a, b) => ts(a.occurredAt) - ts(b.occurredAt)).slice(-20),
    byMode: { ...cur.byMode, [mode]: { ...ms, attempts: ms.attempts + 1, recalled: ms.recalled + (ok ? 1 : 0), missed: ms.missed + (ok ? 0 : 1), lastAnsweredAt: latestTs(ms.lastAnsweredAt, r.occurredAt) } }
  };
}

export function isWordReadyForPractice(word, now = new Date()) {
  const s = normalizeWordPracticeStats(word), t = now.getTime(), ans = ts(s.lastAnsweredAt), due = ts(word?.nextReviewDate || word?.createdAt);
  const recallDays = s.successfulRecallDays + s.legacySuccessfulReviews;
  if (word?.srs?.algorithm === 'FSRS-6') return !(s.lastAnswerCorrect === true && ans && due <= ans && t - ans < 600_000) && Boolean(due && due <= t);
  const reliable = recallDays >= 3 && s.lastAnswerCorrect !== false && !s.consecutiveMisses && !normMistakes(word).consecutiveFailures;
  if (due && due <= t) return !(reliable && ts(s.lastUnaidedRecallAt) && t - ts(s.lastUnaidedRecallAt) < DAY_MS);
  if (!ans && !s.attempts) return !due;
  if (s.lastAnswerCorrect !== true || !ans || t - ans < DAY_MS || word.mastered || (Number(word.srs?.version || 0) < 3 && Number(word.box) >= 4)) return false;
  return recallDays < 3;
}

function recentFailureCount(word, now, stats = normalizeWordPracticeStats(word)) {
  const cutoff = Math.max(now.getTime() - 14 * DAY_MS, ts(stats.lastCorrectAt || (stats.lastAnswerCorrect === true ? stats.lastAnsweredAt : '')));
  return normMistakes(word).recentFailures.filter(v => { const x = ts(v); return x > cutoff && x <= now.getTime(); }).length;
}

export function wordRecommendationScore(word, options = {}) {
  const now = options.now ? new Date(options.now) : new Date(), s = normalizeWordPracticeStats(word), m = normMistakes(word);
  const mast = word?.mastery && typeof word.mastery === 'object' ? word.mastery : {}, clamp01 = v => Math.min(1, Math.max(0, Number(v) || 0));
  const due = ts(word?.nextReviewDate || word?.createdAt), errRate = s.attempts ? s.missed / s.attempts * Math.pow(0.5, s.consecutiveCorrect) : 0.35;
  const recent = s.recentResults.slice(-8), recentErr = recent.length ? recent.filter(r => !r.correct).length / recent.length : errRate;
  const daysSince = s.lastAnsweredAt ? Math.max(0, (now.getTime() - ts(s.lastAnsweredAt)) / DAY_MS) : 30;
  const penalty = s.lastAnswerCorrect === true && daysSince < 3 ? (3 - daysSince) * 18 + Math.min(30, s.consecutiveCorrect * 6) : 0;
  const config = readFsrsConfig(options.settings), raw = rawFsrsRetrievability(word, now, config);
  const recall = raw === null ? null : calibratedRecallProbability(raw, memoryContextFeatures(word, now, { stats: s }), config.models.recall?.calibration);
  return (recall === null ? 0 : (1 - recall) * 90) + (due > 0 && due <= now.getTime() ? 55 : 0) + recentFailureCount(word, now, s) * 7
    + m.consecutiveFailures * 18 + s.consecutiveMisses * 12 + errRate * 32 + recentErr * 20
    + Math.max(0, 3 - s.successfulRecallDays - s.legacySuccessfulReviews) / 3 * 24
    + (s.timedRecallCount ? Math.min(1, s.recallTimeTotalMs / s.timedRecallCount / 30000) : 0) * 8
    + (1 - Math.max(clamp01(mast.recall), clamp01(mast.context), clamp01(mast.productive), clamp01(mast.speaking))) * 18 - penalty;
}

export function planUrgencyScore(word, now = new Date(), settings) {
  const due = ts(word?.nextReviewDate || word?.createdAt);
  return wordRecommendationScore(word, { now, settings }) + Math.min(30, due && due <= now.getTime() ? Math.min(365, Math.max(0, (now.getTime() - due) / DAY_MS)) : 0);
}

function classifyStudyPlanWord(word, dayStartMs, nowMs, nextDayStartMs, now) {
  const stats = normalizeWordPracticeStats(word), answeredAt = ts(stats.lastAnsweredAt), dueAt = ts(word?.nextReviewDate || word?.createdAt);
  const answeredToday = answeredAt >= dayStartMs && answeredAt <= nowMs;
  const needsSameDay = dueAt > 0 && dueAt < nextDayStartMs && (word?.srs?.algorithm === 'FSRS-6' || dueAt > answeredAt);
  const resultsToday = stats.recentResults.filter(r => { const x = ts(r.occurredAt); return x >= dayStartMs && x <= nowMs; }).length;
  const hadPriorHistory = Math.max(0, stats.attempts - (resultsToday || (answeredToday ? 1 : 0))) > 0 || (Boolean(word.lastReviewedAt) && ts(word.lastReviewedAt) < dayStartMs) || (!answeredToday && count(word.box) > 1);
  return { word, stats, answeredAt, answeredToday, completedToday: answeredToday && stats.lastAnswerCorrect === true && !needsSameDay, missedToday: answeredToday && stats.lastAnswerCorrect === false, hadPriorHistory, dueAt, ready: isWordReadyForPractice(word, now) };
}

export function evaluateDailyStudyPlan(words, settings = {}, options = {}) {
  const now = options.now ? new Date(options.now) : new Date(), evaluationHour = Number.isFinite(Number(options.evaluationHour)) ? Number(options.evaluationHour) : DAILY_EVALUATION_HOUR;
  const dayStart = getStudyDayStart(now, evaluationHour), nextDayStart = getNextStudyDayStart(now, evaluationHour), tomorrowEndMs = getNextStudyDayStart(nextDayStart, evaluationHour).getTime();
  const dayKey = studyDayKey(now, evaluationHour), dayStartMs = dayStart.getTime(), nextDayStartMs = nextDayStart.getTime(), nowMs = now.getTime();
  const planSize = Math.max(1, Math.round(Number(options.targetSize) || Math.max(5, Math.min(50, Math.round(Number(settings?.practiceSessionSize) || 20)))));
  const saved = !options.ignoreSavedPlan && settings?.dailyStudyPlan && typeof settings.dailyStudyPlan === 'object' ? settings.dailyStudyPlan : null;
  const savedMatches = Boolean(saved && saved.version === 2 && saved.dayKey === dayKey && (!settings?.activeNotebook || !saved.notebook || saved.notebook === settings.activeNotebook) && Number(saved.planSize) === planSize && (Array.isArray(saved.reviseIds) || Array.isArray(saved.learnIds)));
  const savedIds = new Set(savedMatches ? [...(saved.reviseIds || []), ...(saved.learnIds || [])].map(String) : []);
  const valid = (Array.isArray(words) ? words : []).filter(isValidWord);
  const savedSpellings = new Map(valid.filter(w => savedIds.has(String(w.id))).map(w => [spellingOf(w), String(w.id)]));
  const infoById = new Map(valid.map(w => [String(w.id), classifyStudyPlanWord(w, dayStartMs, nowMs, nextDayStartMs, now)]));
  const scores = new Map(valid.map(w => [w.id, planUrgencyScore(w, now, settings)]));
  const compareUrgency = (a, b) => {
    const la = infoById.get(String(a.id)), rb = infoById.get(String(b.id));
    return (la.answeredToday || la.ready ? 0 : 1) - (rb.answeredToday || rb.ready ? 0 : 1) || (la.dueAt <= nowMs ? 0 : 1) - (rb.dueAt <= nowMs ? 0 : 1)
      || (scores.get(b.id) || 0) - (scores.get(a.id) || 0) || la.dueAt - rb.dueAt || la.answeredAt - rb.answeredAt || String(a.id).localeCompare(String(b.id));
  };
  const rankedValid = [...valid].sort(compareUrgency), distinctWords = [], seenSpellings = new Set();
  for (const w of rankedValid) {
    const sp = spellingOf(w);
    if (!sp || seenSpellings.has(sp) || (savedSpellings.has(sp) && savedSpellings.get(sp) !== String(w.id))) continue;
    seenSpellings.add(sp); distinctWords.push(w);
  }
  const wordById = new Map(distinctWords.map(w => [String(w.id), w]));
  let plannedReviseIds = [], plannedLearnIds = [];
  if (savedMatches) {
    const rawRev = [...new Set((saved.reviseIds || []).map(String))].filter(id => wordById.has(id));
    const rawLearn = [...new Set((saved.learnIds || []).map(String))].filter(id => wordById.has(id) && !rawRev.includes(id));
    if (rawRev.length || rawLearn.length || !distinctWords.length) {
      plannedReviseIds = [...rawRev]; plannedLearnIds = [...rawLearn];
      const locked = new Set([...plannedReviseIds, ...plannedLearnIds]);
      const pushPlan = (id, info) => { locked.add(id); (info.hadPriorHistory || info.missedToday ? plannedReviseIds : plannedLearnIds).push(id); };
      for (const w of distinctWords) {
        const id = String(w.id), info = infoById.get(id);
        if (locked.has(id) || !info.answeredToday) continue;
        if (locked.size >= planSize) {
          const dropId = [...plannedLearnIds].reverse().find(c => !infoById.get(c)?.answeredToday) || [...plannedReviseIds].reverse().find(c => !infoById.get(c)?.answeredToday);
          if (dropId) { locked.delete(dropId); plannedLearnIds = plannedLearnIds.filter(x => x !== dropId); plannedReviseIds = plannedReviseIds.filter(x => x !== dropId); }
        }
        if (locked.size < planSize) pushPlan(id, info);
      }
      for (const w of distinctWords) { if (locked.size >= planSize) break; const id = String(w.id), info = infoById.get(id); if (!locked.has(id) && ts(w.createdAt) >= dayStartMs && info.ready) pushPlan(id, info); }
    }
  }
  if (!plannedReviseIds.length && !plannedLearnIds.length && distinctWords.length) {
    const practiced = distinctWords.filter(w => infoById.get(String(w.id)).answeredToday).slice(0, planSize), practicedIds = new Set(practiced.map(w => String(w.id)));
    const remaining = Math.max(0, planSize - practiced.length);
    const unpracticed = distinctWords.filter(w => { const info = infoById.get(String(w.id)); return !practicedIds.has(String(w.id)) && (info.ready || (info.dueAt > nowMs && info.dueAt < nextDayStartMs)); });
    const revCands = unpracticed.filter(w => infoById.get(String(w.id)).hadPriorHistory), learnCands = unpracticed.filter(w => !infoById.get(String(w.id)).hadPriorHistory);
    let revQ = 0, learnQ = 0;
    if (revCands.length && learnCands.length) {
      learnQ = Math.min(learnCands.length, Math.max(0, Math.min(remaining, Math.min(planSize, Math.max(1, Math.round(planSize * 0.3))) - practiced.filter(w => !infoById.get(String(w.id)).hadPriorHistory).length)));
      revQ = Math.min(revCands.length, Math.max(0, remaining - learnQ));
      if (revQ + learnQ < remaining) { revQ = Math.min(revCands.length, remaining - learnQ); learnQ = Math.min(learnCands.length, remaining - revQ); }
    } else if (!revCands.length) learnQ = Math.min(learnCands.length, remaining);
    else revQ = Math.min(revCands.length, remaining);
    for (const w of practiced) (infoById.get(String(w.id)).hadPriorHistory ? plannedReviseIds : plannedLearnIds).push(String(w.id));
    plannedReviseIds.push(...revCands.slice(0, revQ).map(w => String(w.id)));
    plannedLearnIds.push(...learnCands.slice(0, learnQ).map(w => String(w.id)));
  }
  const allPlannedIds = [...plannedReviseIds, ...plannedLearnIds], plannedSet = new Set(allPlannedIds), initRevSet = new Set(plannedReviseIds);
  const reviseToday = [], learnToday = [], completedToday = [];
  for (const id of allPlannedIds) {
    const w = wordById.get(id), info = infoById.get(id); if (!w || !info) continue;
    (info.completedToday ? completedToday : (initRevSet.has(id) || info.missedToday || info.hadPriorHistory) ? reviseToday : learnToday).push(w);
  }
  const todayWords = [...reviseToday, ...learnToday].sort(compareUrgency), readyTodayWords = todayWords.filter(w => infoById.get(String(w.id)).ready);
  const readyIds = new Set(readyTodayWords.map(w => String(w.id))), waitingTodayWords = todayWords.filter(w => !readyIds.has(String(w.id)));
  const upcomingTimes = waitingTodayWords.flatMap(w => { const i = infoById.get(String(w.id)); return [i.dueAt, i.answeredAt + 600_000, i.answeredAt + DAY_MS, ts(i.stats.lastUnaidedRecallAt) + DAY_MS].filter(t => t > nowMs && t < nextDayStartMs && isWordReadyForPractice(w, new Date(t))); });
  const tomorrowSpellings = new Set();
  const reviseTomorrow = rankedValid.filter(w => {
    const i = infoById.get(String(w.id)), sp = spellingOf(w);
    if (!sp || tomorrowSpellings.has(sp) || !(i.hadPriorHistory || i.answeredToday) || i.dueAt < nextDayStartMs || i.dueAt >= tomorrowEndMs) return false;
    tomorrowSpellings.add(sp); return true;
  });
  const deferredWords = distinctWords.filter(w => { const i = infoById.get(String(w.id)); return !plannedSet.has(String(w.id)) && (i.ready || (i.dueAt > nowMs && i.dueAt < nextDayStartMs)); });
  const evaluatedAt = dayStart.toISOString(), nextEvaluationAt = nextDayStart.toISOString();
  return {
    dayKey, evaluationHour, evaluatedAt, nextEvaluationAt, planSize, reviseToday, learnToday, completedToday, reviseTomorrow,
    todayWords, readyTodayWords, waitingTodayWords, deferredWords, nextReadyAt: upcomingTimes.length ? new Date(Math.min(...upcomingTimes)).toISOString() : null,
    allPlannedTodayWords: [...todayWords, ...completedToday], reviseTodayCount: reviseToday.length, learnTodayCount: learnToday.length, completedTodayCount: completedToday.length,
    practicedTodayCount: allPlannedIds.filter(id => infoById.get(id)?.answeredToday).length, reviseTomorrowCount: reviseTomorrow.length, scheduledTomorrowCount: reviseTomorrow.length,
    deferredCount: deferredWords.length, plannedTodayCount: allPlannedIds.length, remainingTodayCount: todayWords.length, readyTodayCount: readyTodayWords.length,
    waitingTodayCount: waitingTodayWords.length, isPlanComplete: allPlannedIds.length > 0 && todayWords.length === 0,
    snapshot: { version: 2, dayKey, notebook: String(settings?.activeNotebook || ''), evaluatedAt, nextEvaluationAt, planSize, reviseIds: plannedReviseIds, learnIds: plannedLearnIds }
  };
}

export function ensureDailyStudyPlan(p, options = {}) {
  if (!p || typeof p.getSettings !== 'function') return {};
  const settings = p.getSettings(), snap = evaluateDailyStudyPlan(getScheduledPracticeWords(p), settings, options).snapshot, cur = settings.dailyStudyPlan;
  const changed = !cur || cur.version !== snap.version || cur.dayKey !== snap.dayKey || cur.notebook !== snap.notebook || Number(cur.planSize) !== snap.planSize || JSON.stringify(cur.reviseIds || []) !== JSON.stringify(snap.reviseIds) || JSON.stringify(cur.learnIds || []) !== JSON.stringify(snap.learnIds);
  if (changed && typeof p.updateSettings === 'function') { p.updateSettings({ dailyStudyPlan: snap }); return p.getSettings(); }
  return settings;
}

const stableDailyTie = (word, mode, now) => { let h = 2166136261; for (const c of `${now.toISOString().slice(0, 10)}|${mode}|${word.id}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

function takeDistinct(pool, limit, ids, sps) {
  const out = [];
  for (const w of pool) { if (out.length >= limit) break; const sp = spellingOf(w); if (!ids.has(w.id) && !sps.has(sp)) { ids.add(w.id); sps.add(sp); out.push(w); } }
  return out;
}

export function selectModeWords(words, options = {}) {
  const now = options.now ? new Date(options.now) : new Date(), mode = String(options.mode || 'independent'), settings = options.settings || readFsrsConfig(), limit = Math.max(0, Math.round(options.limit ?? 10));
  if (!limit) return [];
  if (options.useDailyPlan || options.dailyPlan) {
    const plan = options.dailyPlan && typeof options.dailyPlan === 'object' ? options.dailyPlan : evaluateDailyStudyPlan(words, settings, { now, targetSize: options.planSize });
    const primary = selectModeWords(plan.readyTodayWords, { ...options, useDailyPlan: false, dailyPlan: null, limit }), minWords = count(options.minWords);
    if (primary.length < limit && (options.allowCompletedPlanWords === true || (primary.length > 0 && primary.length < minWords)) && plan.completedToday.length) {
      const ids = new Set(primary.map(w => w.id)), sps = new Set(primary.map(spellingOf));
      const pool = plan.completedToday.filter(w => !ids.has(w.id) && !sps.has(spellingOf(w)));
      return [...primary, ...selectModeWords(pool, { ...options, useDailyPlan: false, dailyPlan: null, includeResting: true, limit: Math.max(0, (options.allowCompletedPlanWords === true ? limit : minWords) - primary.length) })];
    }
    return primary;
  }
  const valid = (Array.isArray(words) ? words : []).filter(w => isValidWord(w) && (options.includeResting === true || isWordReadyForPractice(w, now)));
  if (!valid.length) return [];
  const uniqueSpellings = new Set(valid.map(spellingOf)).size, target = Math.min(limit, uniqueSpellings), extScore = typeof options.priorityScore === 'function' ? options.priorityScore : null;
  const meta = new Map(valid.map(w => {
    const stats = normalizeWordPracticeStats(w), ms = normMode(stats.byMode[mode]), due = ts(w.nextReviewDate || w.createdAt);
    const modeAge = ms.lastSelectedAt ? (now.getTime() - ts(ms.lastSelectedAt)) / DAY_MS : 30, globalAge = stats.lastSelectedAt ? (now.getTime() - ts(stats.lastSelectedAt)) / DAY_MS : 30;
    const score = (extScore ? Number(extScore(w, now)) || 0 : wordRecommendationScore(w, { now, settings })) - (Math.max(0, 4 - modeAge) * 22 + Math.max(0, 1.5 - globalAge) * 16);
    const needsFocus = (due > 0 && due <= now.getTime()) || stats.lastAnswerCorrect === false || stats.consecutiveMisses > 0 || normMistakes(w).consecutiveFailures > 0 || recentFailureCount(w, now, stats) > 0;
    return [w, { stats, ms, due, score, needsFocus, answeredAt: ts(stats.lastAnsweredAt), selectedAt: ts(ms.lastSelectedAt) }];
  }));
  const cmpPriority = (a, b) => { const ma = meta.get(a), mb = meta.get(b); return mb.score - ma.score || ma.due - mb.due || ma.answeredAt - mb.answeredAt || String(a.id).localeCompare(String(b.id)); };
  const cmpRotation = (a, b) => { const ma = meta.get(a), mb = meta.get(b); return (mb.ms.lastSelectedAt ? 0 : 1) - (ma.ms.lastSelectedAt ? 0 : 1) || ma.selectedAt - mb.selectedAt || ma.ms.selections - mb.ms.selections || ma.stats.selections - mb.stats.selections || mb.score - ma.score || stableDailyTie(a, mode, now) - stableDailyTie(b, mode, now); };
  const ranked = [...valid].sort(cmpPriority), ids = new Set(), sps = new Set();
  if (options.order === 'priority') {
    ranked.sort((a, b) => Number(meta.get(a).due > now.getTime()) - Number(meta.get(b).due > now.getTime()) || cmpPriority(a, b));
    return takeDistinct(ranked, target, ids, sps);
  }
  const prioCount = target >= uniqueSpellings ? target : Math.min(target, Math.max(1, Math.round(target * Math.min(0.5, Math.max(0, Number(options.priorityShare ?? DEFAULT_PRIORITY_SHARE))))));
  const selected = takeDistinct(ranked, prioCount, ids, sps);
  selected.push(...takeDistinct([...valid].filter(w => options.rotateWithinFocus === true || !meta.get(w).needsFocus).sort(cmpRotation), target - selected.length, ids, sps));
  if (selected.length < target) selected.push(...takeDistinct([...valid].sort(cmpRotation), target - selected.length, ids, sps));
  return selected.sort(cmpPriority);
}

export function applyModeSelectionToWord(word, options = {}) {
  const occurredAt = (options.now ? new Date(options.now) : new Date()).toISOString(), mode = String(options.mode || 'independent'), cur = normalizeWordPracticeStats(word), ms = normMode(cur.byMode[mode]);
  return { ...word, updatedAt: occurredAt, practiceStats: { ...cur, selections: cur.selections + 1, lastSelectedAt: occurredAt, byMode: { ...cur.byMode, [mode]: { ...ms, selections: ms.selections + 1, lastSelectedAt: occurredAt } } } };
}

export function recordModeWordSelections(p, selectedWords, options = {}) {
  const ids = new Set((selectedWords || []).map(w => String(w.id)));
  if (!ids.size) return [];
  const updated = p.getWords().map(w => (ids.has(String(w.id)) ? applyModeSelectionToWord(w, options) : w));
  p.saveWords(updated);
  return updated.filter(w => ids.has(String(w.id)));
}
