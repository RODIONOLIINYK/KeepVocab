import { creditChallenge } from './challenges.js';
import { driveSync } from './driveSync.js?v=18908';
import { localDateKey } from '../utils/dates.js';

const MAX_SESSION_HISTORY = 60;
const STAT_KEYS = ['totalExercises', 'correctExercises', 'sessionsCompleted', 'weakWordsImproved', 'productiveUses', 'speakingMinutes', 'speakingSessions'];
const pos = v => Math.max(0, Number(v) || 0);

export const completedExercisesToday = (settings = {}, now = new Date()) => (settings.reviewsDate === localDateKey(now) ? pos(settings.reviewsToday) : 0);

export function normalizeLearningStats(settings = {}) {
  const c = settings.learningStats && typeof settings.learningStats === 'object' ? settings.learningStats : {};
  return { version: 1, challengeByDevice: c.challengeByDevice || {}, ...Object.fromEntries(STAT_KEYS.map(k => [k, pos(c[k])])), lastSessionAt: String(c.lastSessionAt || ''), sessionHistory: Array.isArray(c.sessionHistory) ? c.sessionHistory.slice(-MAX_SESSION_HISTORY) : [] };
}

function updateStats(p, mutate, opts) {
  const stats = normalizeLearningStats(p.getSettings());
  mutate(stats); p.updateSettings({ learningStats: stats }, opts);
  return stats;
}

export function recordLearningExercise(result, p = driveSync) {
  if (!p?.getSettings || !p?.updateSettings) return null;
  return updateStats(p, s => {
    s.totalExercises += 1;
    s.challengeByDevice = creditChallenge(s.challengeByDevice, p.deviceId || 'local', result);
    if (result.correct) { s.correctExercises += 1; if (['productive', 'speaking'].includes(result.recallType)) s.productiveUses += 1; }
  }, { silent: true });
}

export function recordSessionCompletion(session, summary = {}, p = driveSync) {
  const completedAt = summary.completedAt || new Date().toISOString();
  return updateStats(p, s => {
    s.sessionsCompleted += 1; s.lastSessionAt = completedAt; s.weakWordsImproved += pos(summary.weakWordsImproved);
    s.sessionHistory = [...s.sessionHistory, { id: session.id, kind: summary.kind || 'daily', completedAt, exercises: pos(summary.exercises) || session.exercises?.length || 0, correct: pos(summary.correct), minutes: pos(summary.minutes) }].slice(-MAX_SESSION_HISTORY);
  });
}

export const recordSpeakingStats = ({ minutes = 0, completedAt = new Date().toISOString() } = {}, p = driveSync) => updateStats(p, s => { s.speakingMinutes += pos(minutes); s.speakingSessions += 1; s.lastSessionAt = completedAt; });
