// FSRS-6 memory states (recall, recognition, assisted), config, and pre-answer features.
// Worker-safe: zero persistence or DOM imports.
import { default_w, clipParameters, fsrs, createEmptyCard, State, FSRSAlgorithm, dateDiffInDays } from '../vendor/fsrs.js';
import { normalizeWordPracticeStats } from './wordSelection.js?v=18908';
import { reviewHistorySources } from './reviewHistory.js';
import { sourceDefinitionFingerprint } from './learningDefinitions.js?v=18908';

export const SRS_VERSION = 4, FSRS_MODEL = 'FSRS-6', MINUTE_MS = 60000, DAY_MS = 86400000, FSRS_DAY_MS = DAY_MS, MEMORY_FEATURE_VERSION = 1;
export const FSRS_CHANNELS = ['recall', 'recognition', 'assisted'], FSRS_DEFAULT_WEIGHTS = [...default_w];
export const BOX_INTERVALS = Object.freeze({ 1: 1, 2: 3, 3: 7, 4: 14, 5: 30 });
export const MEMORY_FEATURE_NAMES = ['word length', 'phrase length', 'noun', 'verb', 'adjective', 'adverb', 'recent errors', 'consecutive misses', 'consecutive correct', 'unaided success rate', 'past hint rate', 'average past recall time', 'last answer time', 'last confidence', 'previous recognition', 'previous assisted answer', 'confusions', 'recall days', 'hours since last answer', 'local hour sine', 'local hour cosine', 'session position', 'bias'];
export { createEmptyCard, State, FSRSAlgorithm };

const RATINGS = ['again', 'hard', 'good', 'easy'], CARD_KEYS = ['stability', 'difficulty', 'reps', 'lapses', 'scheduled_days', 'elapsed_days', 'learning_steps'];
const clamp = (v, min, max, fb = 0) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : fb);
const scaled = (v, s = 1) => Math.max(0, Math.min(1, (Number(v) || 0) / s));
const validDate = (v, fb = new Date()) => { const d = v ? new Date(v) : null; return d && Number.isFinite(d.getTime()) ? d : fb; };

export const validFsrsWeights = v => Array.isArray(v) && v.length === 21 && v.every(Number.isFinite) && clipParameters(v, 1, true).every((x, i) => Math.abs(x - v[i]) < 1e-8);

export function normalizeFsrsConfig(value = {}) {
  if (!value || typeof value !== 'object') value = {};
  const models = {};
  for (const ch of FSRS_CHANNELS) {
    const m = value.models?.[ch];
    if (m?.algorithm !== FSRS_MODEL || !validFsrsWeights(m.weights)) continue;
    models[ch] = {
      ...m, before: m.before && typeof m.before === 'object' ? m.before : {}, after: m.after && typeof m.after === 'object' ? m.after : {},
      changedParameters: Math.round(clamp(m.changedParameters, 0, 21, 0)), deltaL2: clamp(m.deltaL2, 0, 1e6, 0),
      weights: [...m.weights], revision: Math.max(0, Math.round(Number(m.revision) || 0)),
      calibration: Array.isArray(m.calibration) && m.calibration.length <= 40 && m.calibration.every(Number.isFinite) ? [...m.calibration] : null
    };
  }
  return { version: 1, retention: clamp(value.retention, 0.8, 0.97, 0.9), maximumInterval: Math.round(clamp(value.maximumInterval, 30, 3650, 365)), automaticTraining: value.automaticTraining !== false, models, updatedAt: String(value.updatedAt || '') };
}

let cachedRaw, cachedConfig;
export function readFsrsConfig(settings) {
  if (settings) return normalizeFsrsConfig(settings.fsrs || settings);
  try {
    const raw = globalThis.localStorage?.getItem('keepvocab_settings') || '';
    if (raw !== cachedRaw) { cachedRaw = raw; cachedConfig = normalizeFsrsConfig(JSON.parse(raw || '{}').fsrs); }
    return cachedConfig || normalizeFsrsConfig();
  } catch { return normalizeFsrsConfig(); }
}

export function mergeFsrsConfig(left, right, preferred) {
  const a = normalizeFsrsConfig(left), b = normalizeFsrsConfig(right), ta = Date.parse(a.updatedAt) || 0, tb = Date.parse(b.updatedAt) || 0;
  const base = normalizeFsrsConfig(ta > tb ? a : tb > ta ? b : preferred || left || right);
  for (const ch of FSRS_CHANNELS) {
    const best = [a.models[ch], b.models[ch]].filter(Boolean).sort((x, y) => (Date.parse(y.trainedAt) || 0) - (Date.parse(x.trainedAt) || 0) || JSON.stringify(y).localeCompare(JSON.stringify(x)))[0];
    if (best) base.models[ch] = best;
  }
  return base;
}

const schedulers = new Map();
export function fsrsScheduler(config, channel = 'recall') {
  config = normalizeFsrsConfig(config);
  const w = config.models[channel]?.weights || FSRS_DEFAULT_WEIGHTS, key = JSON.stringify([w, config.retention, config.maximumInterval]);
  if (!schedulers.has(key)) {
    schedulers.set(key, fsrs({ w, request_retention: config.retention, maximum_interval: config.maximumInterval, enable_fuzz: false, enable_short_term: true, learning_steps: ['1m', '10m'], relearning_steps: ['10m'] }));
    if (schedulers.size > 8) schedulers.delete(schedulers.keys().next().value);
  }
  return schedulers.get(key);
}

export const isValidFsrsCard = c => Boolean(c && Number.isFinite(Date.parse(c.due)) && [0, 1, 2, 3].includes(c.state) && CARD_KEYS.every(k => Number.isFinite(c[k]) && c[k] >= 0) && c.stability <= 36500 && c.difficulty <= 10 && (c.state === State.New || (c.stability >= 0.001 && c.difficulty >= 1 && Number.isFinite(Date.parse(c.last_review)))));
export const serializeFsrsCard = c => ({ due: new Date(c.due).toISOString(), stability: c.stability, difficulty: c.difficulty, elapsed_days: c.elapsed_days, scheduled_days: c.scheduled_days, reps: c.reps, lapses: c.lapses, learning_steps: c.learning_steps, state: c.state, last_review: c.last_review ? new Date(c.last_review).toISOString() : null });
export const deserializeFsrsCard = (v, now = new Date()) => (isValidFsrsCard(v) ? { ...v, due: new Date(v.due), last_review: v.last_review ? new Date(v.last_review) : undefined } : createEmptyCard(now));
export const reviewChannel = (r = {}) => (r.hintsUsed > 0 ? 'assisted' : r.recallType === 'recognition' || (r.recallType === 'context' && !r.producedUnaided) ? 'recognition' : r.correct && r.producedUnaided === false ? 'assisted' : 'recall');
export const elapsedFsrsDays = (prev, now) => (prev ? Math.max(0, dateDiffInDays(new Date(prev), new Date(now))) : 0);

export function rawFsrsRetrievability(word, now = new Date(), settings) {
  const card = word?.srs?.cards?.recall;
  if (card?.state === State.New) return null;
  const last = card?.last_review || word?.practiceStats?.lastUnaidedRecallAt || word?.lastRecalledAt || word?.lastReviewedAt, stability = card?.stability || word?.srs?.stabilityDays;
  return last && stability > 0 ? fsrsScheduler(readFsrsConfig(settings), 'recall').forgetting_curve(elapsedFsrsDays(last, now), stability) : null;
}

export function memoryContextFeatures(word, now = new Date(), { stats = word?.practiceStats || {}, position = 0 } = {}) {
  const prev = word?.lastExerciseResult || {}, recent = Array.isArray(stats.recentResults) ? stats.recentResults.slice(-8) : [];
  const attempts = Math.max(1, Number(stats.attempts) || 0), pos = String(word?.partOfSpeech || '').toLowerCase();
  const confusions = Object.values(word?.mistakes?.confusions || {}).reduce((s, v) => s + Math.max(0, Number(v) || 0), 0);
  const hours = stats.lastAnsweredAt ? Math.max(0, (now - new Date(stats.lastAnsweredAt)) / 3600000) : 720, hour = now.getHours() + now.getMinutes() / 60;
  const log = (v, s) => scaled(Math.log1p(Math.max(0, Number(v) || 0)), s);
  return [
    scaled(String(word?.word || '').length, 24), scaled(String(word?.word || '').trim().split(/\s+/).length, 5), ...['noun', 'verb', 'adjective', 'adverb'].map(t => Number(pos === t)),
    recent.length ? recent.filter(r => !r.correct).length / recent.length : scaled(stats.missed / attempts),
    scaled(stats.consecutiveMisses, 5), scaled(stats.consecutiveCorrect, 10), scaled(stats.unaidedRecalled / attempts), scaled(stats.hintsUsed / attempts, 3),
    log(stats.timedRecallCount ? stats.recallTimeTotalMs / stats.timedRecallCount / 1000 : 0, 5), log(prev.responseTimeMs / 1000, 5),
    prev.confidence == null ? 0 : Math.max(-1, Math.min(1, (prev.confidence - 0.5) * 2)),
    Number(prev.recallType === 'recognition' || (prev.recallType === 'context' && !prev.producedUnaided)), Number(prev.hintsUsed > 0),
    log(confusions, 4), log(stats.successfulRecallDays, 5), log(hours, 7), Math.sin(hour * Math.PI / 12), Math.cos(hour * Math.PI / 12), scaled(position, 30), 1
  ];
}

export const probabilityLogit = v => { const p = Math.max(0.001, Math.min(0.999, v)); return Math.log(p / (1 - p)); };
export function calibratedRecallProbability(probability, context, weights) {
  if (!weights || weights.length !== context.length || !weights.every(Number.isFinite)) return probability;
  return 1 / (1 + Math.exp(-probabilityLogit(probability) - Math.max(-0.5, Math.min(0.5, context.reduce((s, v, i) => s + v * weights[i], 0)))));
}

export function migrateSrsState(word, now = new Date()) {
  const ex = word?.srs && typeof word.srs === 'object' ? word.srs : {}, box = clamp(Math.round(word?.box || 1), 1, 5, 1), due = validDate(word?.nextReviewDate || word?.createdAt, now), cards = {};
  for (const ch of FSRS_CHANNELS) {
    let card = deserializeFsrsCard(ex.cards?.[ch], now);
    if (!ex.cards?.[ch] && ch === 'recall') {
      card = createEmptyCard(due);
      const last = normalizeWordPracticeStats(word).lastUnaidedRecallAt || word?.lastRecalledAt || word?.lastReviewedAt;
      if (last || ex.repetitions > 0) {
        const lastReview = validDate(last || word.createdAt, now);
        card = { ...card, state: State.Review, last_review: lastReview, stability: Math.max(0.1, Number(ex.stabilityDays) || BOX_INTERVALS[box]), difficulty: clamp(ex.difficulty || 5, 1, 10, 5), reps: Math.max(1, Number(ex.repetitions) || box - 1), lapses: Math.max(0, Number(ex.lapses) || 0), scheduled_days: Math.max(0, (due - lastReview) / DAY_MS) };
      }
    }
    cards[ch] = serializeFsrsCard(card);
  }
  return {
    ...word, box, mastered: Boolean(word?.mastered || (box >= 5 && Number(ex.version || 0) < 3)), nextReviewDate: due.toISOString(),
    srs: { ...ex, version: SRS_VERSION, algorithm: FSRS_MODEL, cards, difficulty: cards.recall.difficulty || clamp(ex.difficulty || 5, 1, 10, 5), stabilityDays: cards.recall.stability || Math.max(0.15, Number(ex.stabilityDays) || BOX_INTERVALS[box]), repetitions: Math.max(0, Math.round(Number(ex.repetitions) || (word?.lastReviewedAt ? Math.max(1, box - 1) : 0))), lapses: Math.max(0, Math.round(Number(ex.lapses) || 0)), scheduledDays: Math.max(0, Number(ex.scheduledDays) || 0), lastRating: String(ex.lastRating || ''), lastEvidenceStrength: clamp(ex.lastEvidenceStrength ?? 0.5, 0, 1, 0.5) }
  };
}

const auxiliaryDue = (rc, ok, now) => { const brk = new Date(now.getTime() + (ok ? 10 : 1) * MINUTE_MS); return rc.state === State.New ? brk : !ok ? new Date(Math.min(new Date(rc.due).getTime(), brk.getTime())) : new Date(rc.due); };

export function scheduleWordReviewDetailed(word, rating, options = {}) {
  const grade = RATINGS.indexOf(rating) + 1;
  if (!grade) throw new Error('Invalid review rating.');
  const now = validDate(options.now), config = readFsrsConfig(options.settings), result = options.result || { correct: rating !== 'again', recallType: 'free-recall', producedUnaided: true, hintsUsed: 0 };
  const channel = reviewChannel(result), migrated = migrateSrsState(word, now), prev = migrated.srs, before = deserializeFsrsCard(prev.cards[channel], now);
  const meta = { channel, grade, before: serializeFsrsCard(before), retention: config.retention, revision: config.models[channel]?.revision || 0 };
  if (before.last_review && before.last_review > now) return { word, transition: { ...meta, after: meta.before, scheduled: false } };
  const updated = fsrsScheduler(config, channel).next(before, now, grade).card, cards = { ...prev.cards, [channel]: serializeFsrsCard(updated) };
  const due = channel === 'recall' ? new Date(cards.recall.due) : auxiliaryDue(cards.recall, result.correct, now);
  if (channel !== 'recall') cards.recall = { ...cards.recall, due: due.toISOString() };
  const nextBox = rating === 'again' ? 1 : rating === 'hard' ? migrated.box : Math.min(5, migrated.box + (rating === 'easy' ? 2 : 1));
  const mastery = result.correct && (migrated.mastered || (channel === 'recall' && cards.recall.stability >= 14 && normalizeWordPracticeStats(word).successfulRecallDays >= 2));
  return {
    transition: { ...meta, after: serializeFsrsCard(updated), scheduled: true },
    word: { ...migrated, box: nextBox, mastered: Boolean(mastery), nextReviewDate: due.toISOString(), lastReviewedAt: now.toISOString(), updatedAt: now.toISOString(), srs: { ...prev, cards, difficulty: cards.recall.difficulty || prev.difficulty, stabilityDays: cards.recall.stability || prev.stabilityDays, repetitions: prev.repetitions + 1, lapses: prev.lapses + (rating === 'again' ? 1 : 0), scheduledDays: Math.max(0, (due - now) / DAY_MS), lastRating: rating, lastChannel: channel, lastEvidenceStrength: clamp(options.evidenceStrength ?? 0.65, 0, 1, 0.65) } }
  };
}

export const scheduleWordReview = (word, rating, options = {}) => scheduleWordReviewDetailed(word, rating, options).word;
export const getDueWords = (words = [], now = new Date()) => { const ts = validDate(now, new Date()).getTime(); return (Array.isArray(words) ? words : []).filter(w => validDate(w?.nextReviewDate || w?.createdAt, new Date(0)).getTime() <= ts); };

export function formatInterval(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 90000) return '1 min';
  if (v < 60 * MINUTE_MS) return `${Math.max(2, Math.round(v / MINUTE_MS))} min`;
  if (v < DAY_MS) return `${Math.max(1, Math.round(v / (60 * MINUTE_MS)))} hr`;
  const days = Math.max(1, Math.round(v / DAY_MS));
  return days < 30 ? `${days} day${days === 1 ? '' : 's'}` : `${Math.max(1, Math.round(days / 30))} mo`;
}

export function getRatingPreviews(word, now = new Date(), options = {}) {
  const ref = validDate(now);
  return Object.fromEntries(RATINGS.map(rating => {
    const scheduled = scheduleWordReview(word, rating, { ...options, now: ref, result: options.result ? { ...options.result, correct: rating !== 'again' } : undefined });
    const intervalMs = new Date(scheduled.nextReviewDate) - ref;
    return [rating, { rating, nextReviewDate: scheduled.nextReviewDate, intervalMs, label: formatInterval(intervalMs) }];
  }));
}

export function replayWordFsrsHistory(word, events, settings, { preserveDue = false, sourceFingerprint = '' } = {}) {
  const ownFp = sourceDefinitionFingerprint(word), sourceKeys = new Set(reviewHistorySources(word).map(s => JSON.stringify([s.wordId, s.senseId])));
  const eligible = e => (e.wordId === word.id && (!sourceFingerprint || e.senseId === sourceFingerprint))
    || ((!sourceFingerprint || sourceFingerprint === ownFp) && (!e.monthYear || e.monthYear === word.monthYear) && sourceKeys.has(JSON.stringify([e.wordId, e.senseId])));
  const history = [...new Map((events || []).filter(e => e.memory?.scheduled && eligible(e)).map(e => [e.id, e])).values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  if (!history.length) return word;
  const config = readFsrsConfig(settings), migrated = migrateSrsState(word, new Date(history[0].occurredAt)), cards = { ...migrated.srs.cards }, seen = new Set();
  let due = new Date(cards.recall.due);
  for (const e of history) {
    if (!seen.has(e.channel)) { cards[e.channel] = e.memory.before; seen.add(e.channel); }
    const now = new Date(e.occurredAt), before = deserializeFsrsCard(cards[e.channel], now);
    if (before.last_review && before.last_review > now) continue;
    cards[e.channel] = serializeFsrsCard(fsrsScheduler(config, e.channel).next(before, now, e.grade).card);
    if (e.channel === 'recall') due = new Date(cards.recall.due);
    else if ((!cards.recall.last_review || Date.parse(cards.recall.last_review) <= now.getTime()) && (cards.recall.state === State.New || !e.correct)) due = auxiliaryDue(cards.recall, e.correct, now);
  }
  if (preserveDue) due = validDate(word.nextReviewDate, due);
  cards.recall = { ...cards.recall, due: due.toISOString() };
  return { ...word, nextReviewDate: due.toISOString(), srs: { ...migrated.srs, cards, difficulty: cards.recall.difficulty || migrated.srs.difficulty, stabilityDays: cards.recall.stability || migrated.srs.stabilityDays, parametersRevision: Object.fromEntries(FSRS_CHANNELS.map(ch => [ch, config.models[ch]?.revision || 0])) } };
}
