import { completedExercisesToday } from './learningStats.js?v=18908';
import { getDueWords } from './srsEngine.js?v=18908';
import { masteryStage, normalizeMastery, normalizeMistakes } from './exerciseResult.js?v=18908';
import { canBuildSentenceExercise } from './sentenceBuilder.js';
import { ensureDailyStudyPlan, evaluateDailyStudyPlan, isWordReadyForPractice, normalizeWordPracticeStats, planUrgencyScore, selectModeWords } from './wordSelection.js?v=18908';

export { ensureDailyStudyPlan, evaluateDailyStudyPlan };
export const DEFAULT_SESSION_SIZE = 20;
export const practicePriorityScore = planUrgencyScore;
export const practiceSessionSize = (settings = {}) => Math.max(5, Math.min(50, Math.round(Number(settings.practiceSessionSize) || DEFAULT_SESSION_SIZE)));

const spellingOf = w => String(w?.word || '').trim().toLowerCase();

export function buildScheduledPracticeSession(words, settings = {}, options = {}) {
  const now = options.now ? new Date(options.now) : new Date();
  const targetSize = Math.max(1, Math.round(Number(options.targetSize) || practiceSessionSize(settings)));
  const dailyGoal = Math.max(1, Math.min(200, Math.round(Number(settings.dailyGoal) || 20)));
  const dailyPlan = evaluateDailyStudyPlan(words, settings, { now, targetSize });
  const session = buildDailySession(dailyPlan.readyTodayWords, { now, targetSize: Math.max(1, dailyPlan.readyTodayWords.length || targetSize), settings, choicePool: words });
  return { ...session, dueWordCount: dailyPlan.remainingTodayCount, dailyGoal, dailyGoalComplete: dailyPlan.isPlanComplete || completedExercisesToday(settings, now) >= dailyGoal, dailyPlan };
}

export function needsLearningTopUp(word, now = new Date()) {
  const dueAt = Date.parse(word.nextReviewDate || word.createdAt);
  return Number.isFinite(dueAt) && dueAt > now.getTime() && normalizeWordPracticeStats(word).lastAnswerCorrect === true && isWordReadyForPractice(word, now);
}

export function weaknessScore(word, now = new Date()) {
  const m = normalizeMistakes(word), s = normalizeWordPracticeStats(word), cutoff = now.getTime() - 14 * 86_400_000;
  const lastOk = Date.parse(s.lastCorrectAt || (s.lastAnswerCorrect === true ? s.lastAnsweredAt : '')) || 0;
  const recent = m.recentFailures.filter(v => { const t = Date.parse(v); return t >= cutoff && t > lastOk && t <= now.getTime(); }).length;
  return m.consecutiveFailures * 4 + s.consecutiveMisses * 4 + recent * 2;
}

// A short round can use resting cards, but only due items advance the schedule.
export function buildQuickRound(words, settings, remaining, now = new Date()) {
  const count = Math.min(3, Math.max(0, Math.floor(remaining)));
  const selected = selectPracticeWords(words, { mode: 'quick', settings, limit: count, includeResting: true, now });
  if (!selected.length) return [];
  const singleSpelling = !words.some(w => spellingOf(w) !== spellingOf(selected[0]));
  return Array.from({ length: count }, (_, index) => {
    const word = selected[index % selected.length];
    const repeated = index >= selected.length;
    return { word, typed: singleSpelling || repeated,
      scheduled: !repeated && isWordReadyForPractice(word, now) };
  });
}

export function selectPracticeWords(words, options = {}) {
  return selectModeWords(words, {
    ...options, mode: options.mode || 'practice', limit: Math.max(0, Math.round(options.limit ?? DEFAULT_SESSION_SIZE)),
    now: options.now ? new Date(options.now) : new Date(), order: 'priority',
    priorityScore: (word, now) => practicePriorityScore(word, now, options.settings)
  });
}

export function recommendedExerciseType(word) {
  const stage = masteryStage(normalizeMastery(word)), hasS = canBuildSentenceExercise(word);
  if (stage === 'seen') return word.imageUrl ? 'image-recognition' : 'definition-recognition';
  if (stage === 'recognized') return 'typed-recall';
  if (stage === 'recalled') return hasS ? 'sentence-builder' : 'use-it';
  return stage === 'context' ? 'use-it' : 'typed-recall';
}

function practiceExercises(selected, words) {
  const hasChoices = new Set((Array.isArray(words) ? words : []).map(spellingOf).filter(Boolean)).size > 1;
  const total = selected.length, used = {}, recent = [];
  const maxByMode = { 'image-recognition': Math.max(1, Math.round(total * 0.25)), 'sentence-builder': Math.max(1, Math.round(total * 0.3)), 'context-cloze': Math.max(1, Math.round(total * 0.25)), 'listening-recall': Math.max(1, Math.round(total * 0.25)), 'use-it': Math.min(2, Math.max(1, Math.floor(total / 5))), 'typed-recall': total };
  return selected.map((item, idx) => {
    const w = item.word, stage = masteryStage(normalizeMastery(w));
    const lastMode = String(w?.mastery?.lastExerciseType || w?.lastExerciseResult?.exerciseType || '').toLowerCase().replace(/^daily-/, '');
    const hasS = canBuildSentenceExercise(w), canImg = hasChoices && Boolean(w.imageUrl) && !['recognition', 'assisted'].includes(w.srs?.lastChannel);
    const canUse = ['recalled', 'context', 'productive'].includes(stage) && total >= 3;
    const sModes = hasS ? ['sentence-builder', 'context-cloze'] : [], img = canImg ? ['image-recognition'] : [], use = canUse ? ['use-it'] : [];
    const ladder = stage === 'seen' ? [...img, 'typed-recall', ...(hasS ? ['sentence-builder'] : []), 'listening-recall', ...(hasS ? ['context-cloze'] : [])]
      : stage === 'recognized' ? ['typed-recall', 'listening-recall', ...sModes, ...img]
        : stage === 'recalled' ? [...sModes, 'listening-recall', ...use, 'typed-recall', ...img]
          : [...use, ...sModes, 'listening-recall', 'typed-recall', ...img];
    let bestMode = 'typed-recall', bestScore = -Infinity;
    for (const [rank, mode] of [...new Set(ladder.length ? ladder : ['typed-recall'])].entries()) {
      const count = used[mode] || 0;
      if ((mode !== 'typed-recall' && count >= (maxByMode[mode] || total)) || (total === 1 && mode === 'image-recognition')) continue;
      let score = 40 - rank * 6 + (count === 0 ? 16 : -count * 5);
      if (lastMode && (lastMode === mode || (lastMode === 'spelling' && mode === 'listening-recall'))) score -= 22;
      if (recent.at(-1) === mode) score -= 18;
      if (recent.at(-2) === mode) score -= 6;
      if (count === 0 && ['sentence-builder', 'context-cloze', 'listening-recall'].includes(mode)) score += 6;
      if (score > bestScore) { bestScore = score; bestMode = mode; }
    }
    used[bestMode] = (used[bestMode] || 0) + 1; recent.push(bestMode);
    return { id: `${w.id}-${idx}-${bestMode}`, wordId: w.id, exerciseType: bestMode, source: item.source, immediateRetry: false };
  });
}

export function buildDailySession(words, options = {}) {
  const now = options.now ? new Date(options.now) : new Date(), targetSize = Math.max(1, Math.round(options.targetSize || DEFAULT_SESSION_SIZE));
  const weakOnly = options.kind === 'weak', list = Array.isArray(words) ? words : [], dueWords = getDueWords(list, now);
  const dueWordCount = new Set(dueWords.filter(w => w?.id && w.word && w.definition && isWordReadyForPractice(w, now)).map(spellingOf)).size;
  const pool = weakOnly ? list.filter(w => weaknessScore(w, now) > 0) : dueWords;
  const chosen = selectPracticeWords(pool, { now, limit: targetSize, mode: weakOnly ? 'weak' : 'practice', settings: options.settings });
  const chosenSpellings = new Set(chosen.map(spellingOf));
  const topUps = weakOnly ? [] : selectPracticeWords(list.filter(w => needsLearningTopUp(w, now) && !chosenSpellings.has(spellingOf(w))), { now, settings: options.settings, limit: targetSize - chosen.length });
  const dueIds = new Set(dueWords.map(w => w.id));
  const selected = [...chosen, ...topUps].map(w => {
    const s = normalizeWordPracticeStats(w);
    const source = weakOnly ? 'weak' : !dueIds.has(w.id) ? 'growth' : s.lastAnswerCorrect === false || normalizeMistakes(w).consecutiveFailures > 0 ? 'weak' : s.attempts > 0 || w.lastReviewedAt ? 'due' : 'growth';
    return { word: w, source };
  });
  const choicePool = Array.isArray(options.choicePool) && options.choicePool.length ? options.choicePool : list;
  const hasChoices = new Set((Array.isArray(choicePool) ? choicePool : []).map(spellingOf)).size > 1;
  const exercises = weakOnly ? selected.map((item, idx) => {
    const rec = recommendedExerciseType(item.word), type = !hasChoices && rec.endsWith('-recognition') ? 'typed-recall' : rec;
    return { id: `${item.word.id}-${idx}-${type}`, wordId: item.word.id, exerciseType: type, source: 'weak', immediateRetry: false };
  }) : practiceExercises(selected, choicePool);
  const composition = exercises.reduce((acc, ex) => ((acc[ex.source] += 1), acc), { due: 0, weak: 0, growth: 0 });
  return {
    id: `daily-${now.toISOString().slice(0, 10)}-${selected.length}`, createdAt: now.toISOString(),
    exercises, wordCount: selected.length, dueWordCount, composition,
    estimatedMinutes: exercises.length ? Math.max(1, Math.ceil(exercises.length * 32 / 60)) : 0
  };
}

export const buildWeakWordsSession = (words, options = {}) => buildDailySession(words, { ...options, kind: 'weak', now: options.now ? new Date(options.now) : new Date(), targetSize: options.targetSize || 12 });
