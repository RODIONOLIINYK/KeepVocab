// Conservative local FSRS-6 parameter fitter via bounded coordinate search.
import { FSRSAlgorithm, CLAMP_PARAMETERS, clipParameters } from '../vendor/fsrs.js';
import { FSRS_DEFAULT_WEIGHTS, MEMORY_FEATURE_NAMES, calibratedRecallProbability, elapsedFsrsDays, probabilityLogit, validFsrsWeights } from './srsEngine.js?v=18908';
import { mergeReviewEvents } from './reviewHistory.js';

export const MIN_TRAINING_REVIEWS = 400, MIN_TRAINING_WORDS = 50;
const clampProb = v => Math.max(0.001, Math.min(0.999, v));
const improveEnough = (a, b) => Number.isFinite(a.logLoss) && a.logLoss <= b.logLoss - Math.max(0.002, b.logLoss * 0.01) && a.brier <= b.brier + 0.001;

export function reviewDatasetFingerprint(events) {
  let hash = 2166136261;
  for (const e of events) for (const c of JSON.stringify([e.id, e.grade, e.occurredAt, e.context])) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function predictReviewHistory(events, weights, cutoff = Infinity) {
  const algo = new FSRSAlgorithm({ w: weights, enable_short_term: true }), states = new Map(), preds = [];
  for (const event of events) {
    const key = JSON.stringify([event.wordId, event.senseId, event.channel]), b = event.memory.before;
    const prev = states.get(key) || { state: b.state ? { stability: b.stability, difficulty: b.difficulty } : null, last: b.last_review };
    const elapsed = elapsedFsrsDays(prev.last, event.occurredAt);
    if (prev.state && elapsed > 0) preds.push({ event, probability: clampProb(algo.forgetting_curve(elapsed, prev.state.stability)), correct: event.grade !== 1, training: Date.parse(event.occurredAt) <= cutoff });
    states.set(key, { state: algo.next_state(prev.state, elapsed, event.grade), last: event.occurredAt });
  }
  return preds;
}

export function predictionMetrics(preds, calibration = null) {
  if (!preds.length) return { count: 0, logLoss: null, brier: null };
  let logLoss = 0, brier = 0;
  for (const item of preds) {
    const p = clampProb(calibratedRecallProbability(item.probability, item.event.context, calibration)), y = Number(item.correct);
    logLoss -= y * Math.log(p) + (1 - y) * Math.log(1 - p); brier += (p - y) ** 2;
  }
  return { count: preds.length, logLoss: logLoss / preds.length, brier: brier / preds.length };
}

export function fitMemoryCalibration(preds) {
  const examples = preds.filter(item => item.event.context.length === MEMORY_FEATURE_NAMES.length);
  if (examples.length < 200 || examples.filter(item => !item.correct).length < 20) return null;
  const w = Array(MEMORY_FEATURE_NAMES.length).fill(0);
  for (let epoch = 0; epoch < 80; epoch++) {
    const grad = w.map(v => v * 0.1);
    for (const { event, correct, probability } of examples) {
      const raw = event.context.reduce((s, v, i) => s + v * w[i], 0);
      const err = (1 / (1 + Math.exp(-(probabilityLogit(probability) + Math.max(-0.5, Math.min(0.5, raw))))) - Number(correct)) / examples.length;
      if (Math.abs(raw) < 0.5) for (let i = 0; i < w.length; i++) grad[i] += err * event.context[i];
    }
    for (let i = 0; i < w.length; i++) w[i] -= 0.25 * grad[i];
  }
  return w;
}

export function optimizeFsrsChannel(input, channel, previous = null, { progress = () => {} } = {}) {
  const grouped = new Map();
  for (const e of mergeReviewEvents(input)) {
    if (e.channel !== channel || !e.memory.scheduled || (e.memory.before.last_review && Date.parse(e.memory.before.last_review) > Date.parse(e.occurredAt))) continue;
    const key = JSON.stringify([e.wordId, e.senseId]); (grouped.get(key) || grouped.set(key, []).get(key)).push(e);
  }
  const selected = []; let remaining = 6000;
  for (const h of [...grouped.values()].sort((a, b) => b.at(-1).occurredAt.localeCompare(a.at(-1).occurredAt))) if (h.length <= remaining && selected.length < 1000) { selected.push(h); remaining -= h.length; }
  const events = selected.flat().sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  const baseline = validFsrsWeights(previous?.weights) ? previous.weights : FSRS_DEFAULT_WEIGHTS, datasetFingerprint = reviewDatasetFingerprint(events);
  if (datasetFingerprint === previous?.datasetFingerprint) return { accepted: false, reason: 'No new review history.', datasetFingerprint };
  const obs = predictReviewHistory(events, baseline), eligible = obs.length, failures = obs.filter(i => !i.correct).length;
  const distinctWords = new Set(obs.map(i => JSON.stringify([i.event.wordId, i.event.senseId]))).size, stats = { eligible, failures, distinctWords, datasetFingerprint };
  if (eligible < MIN_TRAINING_REVIEWS || distinctWords < MIN_TRAINING_WORDS || failures < 30 || eligible - failures < 30) return { ...stats, accepted: false, reason: `Needs ${MIN_TRAINING_REVIEWS} spaced reviews across ${MIN_TRAINING_WORDS} meanings, with both remembered and forgotten answers.` };
  const cutoff = Date.parse(obs[Math.floor(obs.length * 0.8) - 1].event.occurredAt), trainEvents = events.filter(e => Date.parse(e.occurredAt) <= cutoff);
  const validation = predictReviewHistory(events, baseline, cutoff).filter(i => !i.training);
  if (validation.length < 60 || validation.filter(i => !i.correct).length < 5 || validation.filter(i => i.correct).length < 5) return { ...stats, accepted: false, reason: 'More later reviews with both outcomes are needed for chronological validation.' };
  const objective = w => predictionMetrics(predictReviewHistory(trainEvents, w)).logLoss + w.reduce((s, v, i) => s + ((v - baseline[i]) / Math.max(0.1, Math.abs(baseline[i]))) ** 2, 0) * 0.002 / 21;
  let weights = [...baseline], best = objective(weights);
  const bounds = CLAMP_PARAMETERS(2, true);
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < 21; i++) {
      const step = Math.max(0.001, Math.abs(baseline[i]) * 0.25, (bounds[i][1] - bounds[i][0]) * 0.005) * 0.5 ** pass;
      let winner = weights;
      for (const dir of [-1, 1]) {
        const cand = [...weights]; cand[i] = weights[i] + dir * step;
        const clipped = clipParameters(cand, 1, true);
        if (clipped.slice(1, 4).some((v, j) => v < clipped[j])) continue;
        const loss = objective(clipped);
        if (Number.isFinite(loss) && loss < best - 1e-8) { best = loss; winner = clipped; }
      }
      weights = winner;
    }
    progress({ channel, pass: pass + 1, total: 4 });
  }
  const preds = predictReviewHistory(events, weights, cutoff), trainPreds = preds.filter(i => i.training), heldOut = preds.filter(i => !i.training);
  const before = predictionMetrics(validation, previous?.calibration), prevMem = predictionMetrics(validation), candMetrics = predictionMetrics(heldOut);
  const calibration = fitMemoryCalibration(trainPreds), calMetrics = predictionMetrics(heldOut, calibration), useCal = calibration && improveEnough(calMetrics, candMetrics);
  const after = useCal ? calMetrics : candMetrics, accepted = improveEnough(candMetrics, prevMem) && improveEnough(after, before);
  const deltaL2 = Math.hypot(...weights.map((v, i) => v - baseline[i])), changedParameters = weights.filter((v, i) => Math.abs(v - baseline[i]) > 1e-8).length;
  const result = { ...stats, accepted, trainingReviews: trainPreds.length, validationReviews: heldOut.length, before, after, deltaL2, changedParameters, reason: accepted ? 'Personal parameters improved prediction on later, held-out reviews.' : 'The candidate did not improve later-review prediction enough. Current parameters were retained.' };
  if (accepted) result.model = { algorithm: 'FSRS-6', weights, calibration: useCal ? calibration : null, featureVersion: 1, revision: (previous?.revision || 0) + 1, trainedAt: new Date().toISOString(), datasetFingerprint, eligibleReviews: eligible, validationReviews: heldOut.length, before, after, deltaL2, changedParameters, method: 'bounded-coordinate-search-v1' };
  return result;
}
