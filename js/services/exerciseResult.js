import { requestSchedulerTraining } from './fsrsLearning.js';
import { sourceDefinitionFingerprint } from './learningDefinitions.js?v=18908';
import { driveSync } from './driveSync.js?v=18908';
import { memoryContextFeatures, migrateSrsState, reviewChannel, scheduleWordReviewDetailed } from './srsEngine.js?v=18908';
import { recordLearningExercise } from './learningStats.js?v=18908';
import { normalizeWordPracticeStats, updateWordPracticeStats } from './wordSelection.js?v=18908';

export const EXERCISE_RESULT_VERSION = 2;
const RECALL_TYPES = new Set(['recognition', 'free-recall', 'listening-recall', 'context', 'productive', 'speaking']);
const RATINGS = ['again', 'hard', 'good', 'easy'];
const BASE_STRENGTH = { recognition: 0.34, 'free-recall': 0.76, 'listening-recall': 0.8, context: 0.82, productive: 0.94, speaking: 1 };
const LEARNER_STRENGTH = { again: 0.55, hard: 0.42, good: 0.68, easy: 0.9 };
const sessions = new Map();
const resultId = () => globalThis.crypto?.randomUUID?.() || `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const clamp = (v, min = 0, max = 1) => Math.min(max, Math.max(min, Number(v) || 0));
const count = v => Math.max(0, Math.round(Number(v) || 0));

export const normalizeExerciseAnswer = v => String(v || '').trim().toLocaleLowerCase().replace(/[’]/g, "'").replace(/\s+/g, ' ');
export const evaluateRecallAnswer = (expected, response) => normalizeExerciseAnswer(response) === normalizeExerciseAnswer(expected);
export const evaluateChoiceAnswer = (expectedId, selectedId) => String(selectedId || '') === String(expectedId || '');

export function normalizeMastery(word, now = new Date()) {
  const c = word?.mastery && typeof word.mastery === 'object' ? word.mastery : {};
  return { version: 1, seenAt: c.seenAt || word?.createdAt || now.toISOString(), recognition: clamp(c.recognition), recall: clamp(c.recall), context: clamp(c.context), productive: clamp(c.productive), speaking: clamp(c.speaking), lastPracticedAt: c.lastPracticedAt || word?.lastReviewedAt || '', lastExerciseType: String(c.lastExerciseType || '') };
}

export const masteryStage = m => (Math.max(m.productive, m.speaking) >= 0.65 ? 'productive' : m.context >= 0.6 ? 'context' : m.recall >= 0.6 ? 'recalled' : m.recognition >= 0.45 ? 'recognized' : 'seen');

export function normalizeMistakes(word) {
  const c = word?.mistakes && typeof word.mistakes === 'object' ? word.mistakes : {};
  return { version: 1, incorrectAttempts: count(c.incorrectAttempts), consecutiveFailures: count(c.consecutiveFailures), recentFailures: Array.isArray(c.recentFailures) ? c.recentFailures.slice(-20) : [], lastMistakeAt: String(c.lastMistakeAt || ''), byExercise: c.byExercise && typeof c.byExercise === 'object' ? { ...c.byExercise } : {}, confusions: c.confusions && typeof c.confusions === 'object' ? { ...c.confusions } : {} };
}

export function normalizeExerciseResult(input) {
  if (!input?.wordId) throw new Error('Exercise results require a word ID.');
  if (!input?.exerciseType) throw new Error('Exercise results require an exercise type.');
  const recallType = RECALL_TYPES.has(input.recallType) ? input.recallType : 'recognition';
  const rt = input.responseTimeMs != null && input.responseTimeMs !== '' && Number.isFinite(Number(input.responseTimeMs)) ? Math.max(0, Number(input.responseTimeMs)) : null;
  return {
    version: EXERCISE_RESULT_VERSION, id: String(input.id || resultId()), sessionId: String(input.sessionId || '').slice(0, 150),
    position: count(input.position), wordId: String(input.wordId), exerciseType: String(input.exerciseType),
    correct: Boolean(input.correct) && input.learnerRating !== 'again', responseTimeMs: rt, hintsUsed: count(input.hintsUsed), recallType,
    producedUnaided: input.producedUnaided == null ? Boolean(input.correct && !input.hintsUsed && !['recognition', 'context'].includes(recallType)) : Boolean(input.producedUnaided),
    confidence: input.confidence == null ? null : clamp(input.confidence),
    confusedWithWordId: input.confusedWithWordId ? String(input.confusedWithWordId) : '',
    learnerRating: RATINGS.includes(input.learnerRating) ? input.learnerRating : '',
    learnerResponse: String(input.learnerResponse || '').trim().slice(0, 1000),
    occurredAt: input.occurredAt ? new Date(input.occurredAt).toISOString() : new Date().toISOString()
  };
}

export function scoreExerciseEvidence(input, word) {
  const r = normalizeExerciseResult(input);
  if (!r.correct) return { ...r, rating: 'again', evidenceStrength: r.recallType === 'recognition' ? 0.55 : 0.85 };
  if (r.learnerRating) return { ...r, rating: r.learnerRating, evidenceStrength: LEARNER_STRENGTH[r.learnerRating] };
  const evidenceStrength = clamp(BASE_STRENGTH[r.recallType] - Math.min(0.55, r.hintsUsed * 0.2) + (r.producedUnaided ? 0.08 : 0) + (r.responseTimeMs != null && r.responseTimeMs <= 8000 ? 0.06 : 0) + (r.confidence == null ? 0 : (r.confidence - 0.5) * 0.08), 0.15, 1);
  const avg = word?.practiceStats?.timedRecallCount ? word.practiceStats.recallTimeTotalMs / word.practiceStats.timedRecallCount : 0;
  const expected = avg || (['productive', 'speaking'].includes(r.recallType) ? 30000 : 10000 + String(word?.word || '').length * 300);
  const rating = r.hintsUsed || (r.confidence != null && r.confidence < 0.4) ? 'hard' : r.producedUnaided && r.confidence >= 0.9 && r.responseTimeMs != null && r.responseTimeMs < expected ? 'easy' : 'good';
  return { ...r, rating, evidenceStrength };
}

function updateMastery(mastery, r) {
  const next = { ...mastery, lastPracticedAt: r.occurredAt, lastExerciseType: r.exerciseType };
  const field = reviewChannel(r) !== 'recall' ? 'recognition' : ['listening-recall', 'free-recall'].includes(r.recallType) ? 'recall' : r.recallType;
  if (r.correct) { next[field] = clamp(next[field] + 0.18 + r.evidenceStrength * 0.28); if (field !== 'recognition') next.recognition = clamp(next.recognition + 0.08); }
  else next[field] = clamp(next[field] - (field === 'recognition' ? 0.08 : 0.16));
  next.stage = masteryStage(next); return next;
}

function updateMistakes(m, r) {
  if (r.correct) return { ...m, consecutiveFailures: 0 };
  const byExercise = { ...m.byExercise, [r.exerciseType]: Number(m.byExercise[r.exerciseType] || 0) + 1 };
  const confusions = r.confusedWithWordId ? { ...m.confusions, [r.confusedWithWordId]: Number(m.confusions[r.confusedWithWordId] || 0) + 1 } : { ...m.confusions };
  return { ...m, incorrectAttempts: m.incorrectAttempts + 1, consecutiveFailures: m.consecutiveFailures + 1, recentFailures: [...m.recentFailures, r.occurredAt].slice(-20), lastMistakeAt: r.occurredAt, byExercise, confusions };
}

export function applyExerciseResultToWord(word, input, options = {}) {
  const result = scoreExerciseEvidence(input, word);
  if (word.srs?.recentEventIds?.includes(result.id)) return { word, result, duplicate: true };
  const now = new Date(result.occurredAt), migrated = migrateSrsState(word, now), practiceStats = updateWordPracticeStats(migrated, result);
  if (now.getTime() < Date.parse(normalizeWordPracticeStats(word).lastAnsweredAt)) {
    const channel = reviewChannel(result), card = migrated.srs.cards[channel];
    return { word: { ...word, practiceStats, srs: { ...word.srs, recentEventIds: [...(word.srs?.recentEventIds || []), result.id].slice(-24) } }, result, transition: { channel, grade: RATINGS.indexOf(result.rating) + 1, before: card, after: card, scheduled: false } };
  }
  const review = scheduleWordReviewDetailed(migrated, result.rating, { now, settings: options.settings, evidenceStrength: result.evidenceStrength, result }), scheduled = review.word;
  scheduled.srs.recentEventIds = [...(scheduled.srs.recentEventIds || []), result.id].slice(-24);
  const { version, id, confidence, sessionId, position, exerciseType, correct, recallType, producedUnaided, hintsUsed, responseTimeMs, rating, evidenceStrength, occurredAt, learnerResponse } = result;
  return {
    word: {
      ...scheduled, mastery: updateMastery(normalizeMastery(scheduled, now), result), mistakes: updateMistakes(normalizeMistakes(scheduled), result), practiceStats,
      productiveSamples: learnerResponse && ['productive', 'speaking'].includes(recallType) ? [...(Array.isArray(scheduled.productiveSamples) ? scheduled.productiveSamples : []), { text: learnerResponse, exerciseType, correct, createdAt: occurredAt }].slice(-20) : scheduled.productiveSamples,
      lastExerciseResult: { version, id, confidence, sessionId, position, exerciseType, correct, recallType, producedUnaided, hintsUsed, responseTimeMs, rating, evidenceStrength, occurredAt }
    },
    result, transition: review.transition
  };
}

export function recordExerciseResult(input, p = driveSync) {
  const words = p.getWords(), idx = words.findIndex(w => w.id === input?.wordId);
  if (idx === -1) throw new Error('That vocabulary item no longer exists.');
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date(), ts = occurredAt.getTime();
  let session = sessions.get(input.exerciseType);
  if (!session || ts - session.lastAt > 1800000 || ts < session.lastAt) session = { id: resultId(), position: 0 };
  session.lastAt = ts; session.position += 1; sessions.set(input.exerciseType, session);
  const orig = words[idx], applied = applyExerciseResultToWord(orig, { ...input, sessionId: input.sessionId || session.id, position: input.position ?? session.position }, { settings: p.getSettings?.() });
  if (applied.duplicate) return applied;
  words[idx] = applied.word; p.saveWords(words); p.recordReview(new Date(applied.result.occurredAt)); recordLearningExercise(applied.result, p);
  if (applied.transition && p.appendReviewEvent) {
    const event = { ...applied.result, deviceId: p.deviceId || '', channel: applied.transition.channel, grade: applied.transition.grade, senseId: sourceDefinitionFingerprint(orig), monthYear: orig.monthYear || '', memory: applied.transition, context: memoryContextFeatures(orig, occurredAt, { stats: normalizeWordPracticeStats(orig), position: applied.result.position }), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', utcOffsetMinutes: -occurredAt.getTimezoneOffset() };
    void p.appendReviewEvent(event).then(() => requestSchedulerTraining(p)).catch(() => {});
  }
  return applied;
}
