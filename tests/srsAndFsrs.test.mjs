import test from 'node:test';
import assert from 'node:assert/strict';
import { fsrs, createEmptyCard, Rating, FSRSVersion } from 'ts-fsrs';
import {
  DAY_MS, FSRS_DEFAULT_WEIGHTS, MEMORY_FEATURE_NAMES, calibratedRecallProbability, formatInterval,
  getDueWords, getRatingPreviews, memoryContextFeatures, migrateSrsState, readFsrsConfig,
  replayWordFsrsHistory, reviewChannel, scheduleWordReview, serializeFsrsCard
} from '../js/services/srsEngine.js';
import { applyExerciseResultToWord, recordExerciseResult, scoreExerciseEvidence } from '../js/services/exerciseResult.js';
import { DriveSyncService, MemoryStorage } from '../js/services/driveSync.js';
import { ReviewHistoryStore, mergeReviewEvents } from '../js/services/reviewHistory.js';
import { fitMemoryCalibration, optimizeFsrsChannel, predictReviewHistory, predictionMetrics } from '../js/services/fsrsOptimizer.js';
import { sourceDefinitionFingerprint } from '../js/services/learningDefinitions.js';
import { syntheticMemoryHistory } from './fixtures/fsrsHistory.mjs';

const NOW = new Date('2026-08-14T12:00:00.000Z');
const FSRS_NOW = new Date('2026-10-22T10:00:00Z');
const srsWord = (overrides = {}) => ({ id: 'w-test', word: 'resilient', definition: 'able to recover quickly', box: 1, mastered: false, createdAt: '2026-08-01T12:00:00.000Z', nextReviewDate: '2026-08-14T11:00:00.000Z', ...overrides });
const memWord = { id: 'memory-word', word: 'restrain', partOfSpeech: 'verb', definition: 'To stop someone from acting or moving freely.', createdAt: FSRS_NOW.toISOString(), nextReviewDate: FSRS_NOW.toISOString() };
const answer = (overrides = {}) => ({ wordId: memWord.id, exerciseType: 'typed-recall', correct: true, producedUnaided: true, recallType: 'free-recall', hintsUsed: 0, occurredAt: FSRS_NOW.toISOString(), ...overrides });

test('SRS due dates, mastered lapses, rating previews, legacy migration, evidence scoring, and centralized mode reporting', async () => {
  const masteredDue = srsWord({ box: 5, mastered: true, nextReviewDate: '2026-08-14T11:59:00.000Z' });
  const masteredLater = srsWord({ id: 'later', box: 5, mastered: true, nextReviewDate: '2026-09-14T12:00:00.000Z' });
  assert.deepEqual(getDueWords([masteredDue, masteredLater], NOW).map(i => i.id), ['w-test']);

  const failed = scheduleWordReview(srsWord({ box: 5, mastered: true, srs: { stabilityDays: 45, difficulty: 4, repetitions: 8, lapses: 0 } }), 'again', { now: NOW, evidenceStrength: 0.85 });
  assert.deepEqual([failed.box, failed.mastered, failed.srs.lapses], [1, false, 1]);
  assert.ok(new Date(failed.nextReviewDate) - NOW >= 60_000 && new Date(failed.nextReviewDate) - NOW <= 10 * 60_000);

  const target = srsWord({ box: 2, srs: { stabilityDays: 3, difficulty: 5, repetitions: 2, lapses: 0 } });
  const previews = getRatingPreviews(target, NOW);
  for (const [rating, preview] of Object.entries(previews)) {
    const scheduled = scheduleWordReview(target, rating, { now: NOW, evidenceStrength: { again: 0.55, hard: 0.42, good: 0.68, easy: 0.9 }[rating] });
    assert.deepEqual([preview.nextReviewDate, preview.label], [scheduled.nextReviewDate, formatInterval(new Date(scheduled.nextReviewDate) - NOW)]);
  }

  const legacy = srsWord({ box: 4, mastered: true, nextReviewDate: '2026-08-20T12:00:00.000Z' }), migrated = migrateSrsState(legacy, NOW);
  assert.deepEqual([migrated.box, migrated.mastered, migrated.nextReviewDate, migrated.srs.version, migrated.srs.stabilityDays], [4, true, legacy.nextReviewDate, 4, 14]);

  const recog = scoreExerciseEvidence({ wordId: 'w', exerciseType: 'choose-word', correct: true, recallType: 'recognition' });
  const prod = scoreExerciseEvidence({ wordId: 'w', exerciseType: 'use-it', correct: true, recallType: 'productive', producedUnaided: true });
  assert.ok(prod.evidenceStrength > recog.evidenceStrength);
  assert.deepEqual([recog.rating, prod.rating], ['good', 'good']);

  const fRes = applyExerciseResultToWord(srsWord(), { wordId: 'w-test', exerciseType: 'choose-word', correct: false, recallType: 'recognition', confusedWithWordId: 'w-other', occurredAt: NOW.toISOString() });
  assert.deepEqual([fRes.word.mistakes.incorrectAttempts, fRes.word.mistakes.confusions['w-other'], fRes.word.srs.lastRating], [1, 1, 'again']);
  const rRes = applyExerciseResultToWord(fRes.word, { wordId: 'w-test', exerciseType: 'typed-review', correct: true, recallType: 'free-recall', producedUnaided: true, occurredAt: new Date(NOW.getTime() + DAY_MS).toISOString() });
  assert.equal(rRes.word.mistakes.consecutiveFailures, 0);
  assert.ok(rRes.word.mastery.recall > 0);

});

test('FSRS-6 runtime parity, channel isolation, grading rules, previews, idempotent review logs, and replay', async () => {
  assert.match(FSRSVersion, /FSRS-6/); assert.equal(FSRS_DEFAULT_WEIGHTS.length, 21);
  const official = fsrs({ maximum_interval: 365, enable_fuzz: false });
  for (const [name, grade] of [['again', Rating.Again], ['hard', Rating.Hard], ['good', Rating.Good], ['easy', Rating.Easy]]) {
    const exp = official.next(createEmptyCard(FSRS_NOW), FSRS_NOW, grade).card, sch = scheduleWordReview(memWord, name, { now: FSRS_NOW });
    assert.deepEqual([sch.srs.cards.recall, sch.nextReviewDate], [serializeFsrsCard(exp), exp.due.toISOString()]);
  }

  let cur = applyExerciseResultToWord(memWord, answer()).word;
  cur = applyExerciseResultToWord(cur, answer({ occurredAt: cur.nextReviewDate })).word;
  const origCard = structuredClone(cur.srs.cards.recall);
  for (const extra of [{ recallType: 'recognition', producedUnaided: false }, { hintsUsed: 1 }]) {
    const next = applyExerciseResultToWord(cur, answer({ ...extra, occurredAt: new Date(+FSRS_NOW + 3600000).toISOString() })).word;
    assert.deepEqual([next.srs.cards.recall, next.nextReviewDate], [origCard, cur.nextReviewDate]);
  }
  assert.deepEqual([reviewChannel(answer({ recallType: 'context', producedUnaided: false })), reviewChannel(answer({ recallType: 'productive' }))], ['recognition', 'recall']);

  assert.deepEqual([
    scoreExerciseEvidence(answer({ responseTimeMs: 1000 }), memWord).rating,
    scoreExerciseEvidence(answer({ responseTimeMs: 50000 }), memWord).rating,
    scoreExerciseEvidence(answer({ responseTimeMs: 110000 }), memWord).rating,
    scoreExerciseEvidence(answer({ confidence: 0.2 }), memWord).rating,
    scoreExerciseEvidence(answer({ responseTimeMs: 2000, confidence: 0.95 }), memWord).rating,
    scoreExerciseEvidence(answer({ correct: false, confidence: 1 }), memWord).rating
  ], ['good', 'good', 'good', 'hard', 'easy', 'again']);

  const cfg = { fsrs: { retention: 0.95, maximumInterval: 180 } }, ctx = { recallType: 'free-recall', hintsUsed: 1, producedUnaided: false };
  const prevs = getRatingPreviews(memWord, FSRS_NOW, { settings: cfg, result: ctx });
  for (const r of Object.keys(prevs)) assert.equal(prevs[r].nextReviewDate, scheduleWordReview(memWord, r, { now: FSRS_NOW, settings: cfg, result: { ...ctx, correct: r !== 'again' } }).nextReviewDate);

  const persistence = new DriveSyncService(new MemoryStorage());
  persistence.saveWords([{ ...memWord, monthYear: 'October 2026' }]);
  const inp = answer({ id: 'explicit-result', responseTimeMs: 7123, confidence: 0.8, sessionId: 'session', position: 4 });
  recordExerciseResult(inp, persistence);
  assert.equal(recordExerciseResult(inp, persistence).duplicate, true);
  const events = await persistence.getReviewEvents(), ev = events[0];
  assert.deepEqual([events.length, ev.senseId, ev.responseTimeMs, ev.confidence, ev.sessionId, ev.position, ev.channel, ev.context.length, ev.context[8], ev.memory.before.reps, ev.memory.after.reps, persistence.getWords()[0].practiceStats.attempts, (await new ReviewHistoryStore(persistence.storage, undefined).all()).length],
    [1, sourceDefinitionFingerprint(memWord), 7123, 0.8, 'session', 4, 'recall', MEMORY_FEATURE_NAMES.length, 0, 0, 1, 1, 1]);

  const e1 = applyExerciseResultToWord(memWord, answer({ id: 'first' })), e2 = applyExerciseResultToWord(memWord, answer({ id: 'second', occurredAt: new Date(+FSRS_NOW + DAY_MS).toISOString() }));
  const toEv = a => ({ ...a.result, wordId: memWord.id, senseId: sourceDefinitionFingerprint(memWord), channel: a.transition.channel, grade: a.transition.grade, memory: a.transition, context: memoryContextFeatures(memWord, FSRS_NOW) });
  const a = [toEv(e1)], b = [toEv(e2)], union = mergeReviewEvents(a, b, a);
  assert.deepEqual([union.length, union], [2, mergeReviewEvents(b, a)]);
  assert.equal(replayWordFsrsHistory(e2.word, union, {}, { sourceFingerprint: sourceDefinitionFingerprint(memWord) }).srs.cards.recall.reps, 2);
  assert.equal(replayWordFsrsHistory(e2.word, union, {}, { sourceFingerprint: 'different-sense' }), e2.word);
});

test('FSRS optimizer eligibility, synthetic fitting, Brier rejection guard, and bounded context calibration', () => {
  const small = syntheticMemoryHistory({ words: 10, rounds: 6 }), out = optimizeFsrsChannel(small, 'recall');
  assert.equal(out.accepted, false); assert.match(out.reason, /400 spaced/);
  assert.equal(optimizeFsrsChannel(small.map(e => ({ ...e, occurredAt: small[0].occurredAt, memory: { ...e.memory, before: { ...e.memory.before, last_review: small[0].occurredAt } } })), 'recall').eligible, 0);

  const big = syntheticMemoryHistory({ words: 120, rounds: 35 }), progress = [];
  const fit = optimizeFsrsChannel(big, 'recall', null, { progress: d => progress.push(d) });
  assert.deepEqual([progress.length, fit.accepted, fit.model.weights.length], [4, true, 21]);
  assert.ok(fit.changedParameters > 0 && fit.deltaL2 > 0 && fit.after.logLoss < fit.before.logLoss && fit.validationReviews >= 60);
  assert.equal(optimizeFsrsChannel(big, 'recall', fit.model).reason, 'No new review history.');
  assert.ok(predictionMetrics(predictReviewHistory(big, FSRS_DEFAULT_WEIGHTS)).count > 400);
  assert.deepEqual(readFsrsConfig({ fsrs: { models: { recall: fit.model } } }).models.recall.weights, fit.model.weights);

  const brierRej = optimizeFsrsChannel(syntheticMemoryHistory(), 'recall');
  assert.deepEqual([brierRej.accepted, brierRej.model], [false, undefined]);
  assert.ok(brierRej.after.logLoss < brierRej.before.logLoss && brierRej.after.brier > brierRej.before.brier + 0.001);

  const cases = Array.from({ length: 1000 }, (_, i) => {
    const diff = i % 2 === 0;
    return { probability: 0.9, correct: diff ? i % 10 < 6 : true, event: { context: memoryContextFeatures({ word: diff ? 'ambiguous' : 'cat', partOfSpeech: diff ? 'verb' : 'noun' }, FSRS_NOW) } };
  });
  const weights = fitMemoryCalibration(cases.slice(0, 800));
  assert.ok(weights.some(v => Math.abs(v) > 1e-6));
  assert.ok(predictionMetrics(cases.slice(800), weights).logLoss < predictionMetrics(cases.slice(800)).logLoss);
  const p = calibratedRecallProbability(0.9, cases[0].event.context, weights);
  assert.ok(p >= 0.845 && p <= 0.938);
  const initial = memoryContextFeatures(memWord, FSRS_NOW);
  assert.equal(initial.length, MEMORY_FEATURE_NAMES.length);
  assert.deepEqual(initial, memoryContextFeatures({ ...memWord, learnerResponse: 'never a predictor', currentCorrect: true }, FSRS_NOW));
});
