import { CLIP_TAG, CLIP_DIMENSION, IMAGE_TRAINING_RECIPE, MOBILE_IMAGE_TRAINING_BUDGET_MS, getPretrainedInvariantHead } from '../ml/clipConfig.js';
import { decodeFeatures, encodeFullFeatures, normalizedVector, sigmoid } from './imagePreferences.js';
import { validInvariantHead } from './learnedHeads.js';
import { imageRankingAcceptance } from './imagePolicy.js';
export { fitInvariantHead as fitVocabInvariantW, invariantRankingScore as vocabInvariantScore } from './learnedHeads.js';

export const LEGACY_PERSONALIZER_VERSION = 'meaning-mlp-32-16-v1', PERSONALIZER_VERSION = 'meaning-preference-32-16-v3', IMAGE_PREPROCESSING = 'full-frame-letterbox-256-validated-cpu-v2';
export const PERSONALIZER_INPUTS = CLIP_DIMENSION * 2 + 3, PERSONALIZER_LAYERS = [PERSONALIZER_INPUTS, 32, 16, 1], PERSONALIZER_PARAMETERS = PERSONALIZER_INPUTS * 32 + 32 + 32 * 16 + 16 + 16 + 1;
export const PERSONALIZER_LIMIT = .08, PERSONAL_PREFERENCE_LIMIT = .04, CLIP_FUSION_WEIGHT = 0, MLP_FUSION_WEIGHT = 1;
export const PERSONALIZER_FIT_DEFAULTS = Object.freeze({ learningRate: .002, regularization: .001, beta1: .9, beta2: .999, epsilon: 1e-8, gradientClip: 1, maximumGradientNorm: 1, patience: 4, minimumImprovement: .0001 });
const layers = [[PERSONALIZER_INPUTS, 32], [32, 16], [16, 1]], offsets = [];
for (let end = 0, i = 0; i < layers.length; i++) { offsets.push(end); end += layers[i][0] * layers[i][1] + layers[i][1]; }
const clone = v => typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
export const encodeMeaning = v => encodeFullFeatures([...normalizedVector(v), 0, 0, 0]);
export function personalizerInput(features, meaningFeatures) {
  const img = decodeFeatures(features), m = decodeFeatures(meaningFeatures);
  if (img.length !== CLIP_DIMENSION + 3 || m.length !== CLIP_DIMENSION + 3) throw new Error('Preference vectors belong to a different encoder.');
  const res = new Float32Array(PERSONALIZER_INPUTS); for (let i = 0; i < CLIP_DIMENSION; i++) { res[i] = img[i]; res[CLIP_DIMENSION + i] = m[i]; }
  res.set(img.slice(CLIP_DIMENSION), CLIP_DIMENSION * 2); return res;
}
const validHead = m => Boolean(m?.version === PERSONALIZER_VERSION && m.encoder === CLIP_TAG && m.preprocessing === IMAGE_PREPROCESSING && m.weights?.length === PERSONALIZER_PARAMETERS && Array.from(m.weights).every(Number.isFinite));
export const validPersonalizer = m => validHead(m) && (!m.role || ['semantic', 'preference'].includes(m.role)) && (!m.semanticBase || (m.role === 'preference' && validHead(m.semanticBase) && m.semanticBase.role === 'semantic' && !m.semanticBase.semanticBase && (m.semanticBase.genericValidation?.accepted ?? m.semanticBase.validation?.accepted) === true));
export const isCurrentPersonalizer = m => m?.version === PERSONALIZER_VERSION && validPersonalizer(m) && (!m.semanticBase || m.semanticBase.version === PERSONALIZER_VERSION);
export const isValidatedSemanticModel = m => isCurrentPersonalizer(m) && m.role === 'semantic' && (m.genericValidation?.accepted ?? m.validation?.accepted) === true;
export function createPreferencePersonalizer(sem) {
  if (!isValidatedSemanticModel(sem)) return null;
  const model = createPersonalizer(); model.weights = Float32Array.from(sem.weights);
  return { ...model, role: 'preference', pretrained: true, semanticBase: clone(sem), featureInitialization: { source: 'validated-semantic-head', dataset: sem.genericValidation?.dataset || '', weightsSha256: sem.genericValidation?.weightsSha256 || '' } };
}
export function createPersonalizer(seed = 78123) {
  const w = new Float32Array(PERSONALIZER_PARAMETERS), rand = () => { seed = Math.imul(seed, 1664525) + 1013904223 | 0; return ((seed >>> 0) / 4294967296 - .5) * 2; };
  for (let l = 0; l < 2; l++) { const [inp, out] = layers[l], st = offsets[l]; for (let i = 0; i < inp * out; i++) w[st + i] = rand() * Math.sqrt(6 / inp); for (let i = 0; i < out; i++) w[st + inp * out + i] = .01; }
  for (let j = 0; j < 5; j++) {
    w.fill(0, offsets[0] + j * PERSONALIZER_INPUTS, offsets[0] + (j + 1) * PERSONALIZER_INPUTS); w[offsets[0] + PERSONALIZER_INPUTS * 32 + j] = 0; w[offsets[0] + j * PERSONALIZER_INPUTS + CLIP_DIMENSION * 2 + Math.floor(j / 2)] = j % 2 ? -1 : 1;
    w.fill(0, offsets[1] + j * 32, offsets[1] + (j + 1) * 32); w[offsets[1] + j * 32 + j] = 1; w[offsets[1] + 32 * 16 + j] = 0;
  }
  w.set([1, -1, .6, -.6, -.25], offsets[2]);
  return { version: PERSONALIZER_VERSION, encoder: CLIP_TAG, preprocessing: IMAGE_PREPROCESSING, layers: [...PERSONALIZER_LAYERS], weights: w, role: 'preference', revision: 0, trainingDecisionIds: [] };
}
function forward(w, input) {
  const act = [input];
  for (let l = 0; l < layers.length; l++) {
    const [inp, out] = layers[l], st = offsets[l], prev = act[l], next = new Float32Array(out);
    for (let j = 0; j < out; j++) { let z = w[st + inp * out + j]; for (let i = 0; i < inp; i++) z += prev[i] * w[st + j * inp + i]; next[j] = l === 2 ? z : Math.max(0, z); }
    act.push(next);
  }
  return act;
}
const baseScore = f => { const x = decodeFeatures(f); return x[CLIP_DIMENSION] + .6 * x[CLIP_DIMENSION + 1] - .25 * Math.max(0, x[CLIP_DIMENSION + 2]); };
const scoreValid = (m, f, mf) => forward(m.weights, personalizerInput(f, mf))[3][0];
export const personalizerScore = (m, f, mf) => validPersonalizer(m) && mf ? scoreValid(m, f, mf) : baseScore(f);
export const createPersonalizerScorer = m => { const ok = validPersonalizer(m); return (f, mf) => ok && mf ? scoreValid(m, f, mf) : baseScore(f); };

export function activeImageExamples(records = [], resetAt = '') {
  const latest = new Map();
  for (const r of records) {
    if (!r?.meaningFeatures || r.preprocessing !== IMAGE_PREPROCESSING || r.encoder !== CLIP_TAG || Date.parse(r.updatedAt) <= (Date.parse(resetAt) || 0)) continue;
    try { if ([r.features, r.meaningFeatures, ...(r.kind === 'comparison' ? [r.preferredFeatures] : [])].some(v => decodeFeatures(v).length !== CLIP_DIMENSION + 3)) continue; } catch { continue; }
    const k = r.key || r.id, p = latest.get(k); if (!p || r.updatedAt > p.updatedAt || (r.updatedAt === p.updatedAt && r.id > p.id)) latest.set(k, r);
  }
  return [...latest.values()];
}
export function imageDecisions(records) {
  const groups = new Map();
  for (const r of records) { const id = r.decisionId || r.id, g = groups.get(id) || groups.set(id, { id, meaningId: r.meaningId, occurredAt: r.updatedAt, records: [] }).get(id); g.records.push(r); if (r.updatedAt < g.occurredAt) g.occurredAt = r.updatedAt; }
  return [...groups.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}
export function splitImageDecisions(records) {
  const decisions = imageDecisions(activeImageExamples(records)), meanings = new Map();
  for (const d of decisions) { const k = d.meaningId || d.id; (meanings.get(k) || meanings.set(k, []).get(k)).push(d); }
  const h = [...meanings.values()].sort((a, b) => a.at(-1).occurredAt.localeCompare(b.at(-1).occurredAt)), a = Math.floor(h.length * .6), b = Math.floor(h.length * .8);
  return { train: h.slice(0, a).flat(), validation: h.slice(a, b).flat(), test: h.slice(b).flat(), partitionUnit: 'meaning', decisions: decisions.length, meanings: h.length };
}
export function semanticDatasetPartitions(records, idsBySplit) {
  const names = ['train', 'validation', 'test'];
  if (!idsBySplit || typeof idsBySplit !== 'object' || names.some(n => !Array.isArray(idsBySplit[n])) || Object.keys(idsBySplit).some(n => !names.includes(n))) throw new Error('Semantic dataset partitions require train, validation and test ID arrays.');
  const active = activeImageExamples(records); if (active.some(r => r.task !== 'semantic')) throw new Error('Explicit dataset partitions accept semantic training records only.');
  const decisions = imageDecisions(active), byId = new Map(decisions.map(d => [d.id, d])), used = new Set(), mSplits = new Map(), part = {};
  for (const name of names) part[name] = idsBySplit[name].map(id => {
    if (typeof id !== 'string' || !byId.has(id)) throw new Error(`Unknown semantic dataset decision: ${String(id)}`);
    if (used.has(id)) throw new Error(`Duplicate semantic dataset decision: ${id}`);
    used.add(id); const d = byId.get(id), m = d.meaningId || d.id;
    if (d.records.some(r => (r.meaningId || d.id) !== m)) throw new Error(`Semantic decision contains mixed meanings: ${id}`);
    if (mSplits.has(m) && mSplits.get(m) !== name) throw new Error(`Semantic meaning crosses dataset partitions: ${m}`);
    mSplits.set(m, name); return d;
  });
  if (used.size !== decisions.length) throw new Error('Semantic dataset partitions are missing active decisions.');
  return { ...part, partitionUnit: 'meaning', decisions: decisions.length, meanings: mSplits.size, explicit: true };
}
const observations = d => { const p = d.records.filter(r => r.kind === 'comparison'); return p.length ? p.map(r => ({ winner: r.preferredFeatures, loser: r.features, meaning: r.meaningFeatures, weight: 1 / p.length })) : d.records.filter(r => r.label === 0).map(r => ({ rejected: r.features, meaning: r.meaningFeatures, weight: 1 })); };
export function evaluatePersonalizer(model, decisions) {
  const score = createPersonalizerScorer(model);
  const rows = decisions.map(d => {
    const obs = observations(d); let loss = 0, wins = 0, rejectedAboveThreshold = 0;
    for (const r of obs) { const diff = r.rejected ? .3 - score(r.rejected, r.meaning) : score(r.winner, r.meaning) - score(r.loser, r.meaning); if (r.rejected && diff <= 0) rejectedAboveThreshold++; loss -= Math.log(Math.max(1e-8, sigmoid(diff * 8))) * r.weight; wins += Number(diff > 0) * r.weight; }
    return { id: d.id, meaningId: d.meaningId, loss, accuracy: wins, rejectedAboveThreshold, eligible: obs.length > 0 };
  }).filter(r => r.eligible);
  return { decisions: rows.length, rejectedAboveThreshold: rows.reduce((n, r) => n + r.rejectedAboveThreshold, 0), loss: rows.length ? rows.reduce((s, r) => s + r.loss, 0) / rows.length : null, accuracy: rows.length ? rows.reduce((s, r) => s + r.accuracy, 0) / rows.length : null, rows };
}
export function imageModelAcceptance(candidate, incumbent, test, { minimumDecisions = 12, bootstrapSamples = 300 } = {}) {
  const sem = candidate?.role === 'preference' && isValidatedSemanticModel(candidate.semanticBase) ? candidate.semanticBase : null;
  const after = evaluatePersonalizer(candidate, test), before = evaluatePersonalizer(incumbent || sem, test), baseline = evaluatePersonalizer(null, test), semanticBaseline = evaluatePersonalizer(sem, test);
  if (after.decisions < minimumDecisions) return { accepted: false, reason: 'More independent later choices are needed.', before, after, baseline };
  const grouped = new Map(); after.rows.forEach((r, i) => { const id = r.meaningId || r.id; (grouped.get(id) || grouped.set(id, []).get(id)).push(Math.min(before.rows[i].loss, baseline.rows[i].loss, semanticBaseline.rows[i].loss) - r.loss); });
  const deltas = [...grouped.values()].map(xs => xs.reduce((a, b) => a + b, 0) / xs.length);
  if (deltas.length < 4) return { accepted: false, reason: 'More independent later meanings are needed.', before, after, baseline };
  let seed = 81273; const samples = [];
  for (let b = 0; b < bootstrapSamples; b++) { let sum = 0; for (let j = 0; j < deltas.length; j++) { seed = Math.imul(seed, 1664525) + 1013904223 | 0; sum += deltas[(seed >>> 0) % deltas.length]; } samples.push(sum / deltas.length); }
  samples.sort((a, b) => a - b); const lowerBound = samples[Math.floor(samples.length * .05)];
  const accepted = lowerBound > .001 && after.loss < Math.min(before.loss, baseline.loss, semanticBaseline.loss) - .005 && after.accuracy >= before.accuracy && after.accuracy >= baseline.accuracy && after.accuracy >= semanticBaseline.accuracy && after.rejectedAboveThreshold <= Math.min(before.rejectedAboveThreshold, baseline.rejectedAboveThreshold, semanticBaseline.rejectedAboveThreshold);
  return { accepted, lowerBound, before, after, baseline, semanticBaseline, reason: accepted ? 'Improved independent later choices.' : 'Current ranking retained; improvement was not reliable.' };
}
function backward(w, act, outputGrad, grad) {
  let delta = new Float32Array([outputGrad]);
  for (let l = 2; l >= 0; l--) {
    const [inp, out] = layers[l], st = offsets[l], input = act[l], prev = new Float32Array(inp);
    for (let j = 0; j < out; j++) { const d = delta[j]; grad[st + inp * out + j] += d; for (let i = 0; i < inp; i++) { grad[st + j * inp + i] += d * input[i]; if (l > 0) prev[i] += d * w[st + j * inp + i]; } }
    if (l > 0) for (let i = 0; i < inp; i++) if (input[i] <= 0) prev[i] = 0;
    delta = prev;
  }
}
const prepared = ds => ds.map(d => ({ ...d, observations: observations(d).map(r => ({ ...r, a: personalizerInput(r.winner || r.rejected, r.meaning), b: r.loser ? personalizerInput(r.loser, r.meaning) : null })) })).filter(d => d.observations.length);
function batchGradient(model, batch) {
  const grad = new Float32Array(PERSONALIZER_PARAMETERS);
  for (const d of batch) for (const r of d.observations) {
    const a = forward(model.weights, r.a), b = r.b ? forward(model.weights, r.b) : null, diff = b ? a[3][0] - b[3][0] : .3 - a[3][0], err = (sigmoid(diff * 8) - 1) * 8 * r.weight / batch.length;
    backward(model.weights, a, err * MLP_FUSION_WEIGHT * (b ? 1 : -1), grad); if (b) backward(model.weights, b, -err * MLP_FUSION_WEIGHT, grad);
  }
  return grad;
}
export function personalizerLossAndGradient(model, decisions) {
  if (!validPersonalizer(model) || !decisions.length) throw new Error('A current model and nonempty decisions are required.');
  const batch = prepared(decisions); if (!batch.length) throw new Error('No usable observations.');
  return { loss: evaluatePersonalizer(model, decisions).loss, gradient: batchGradient(model, batch) };
}
export function personalizerActivationSignature(model, decisions) {
  if (!validPersonalizer(model)) throw new Error('A current model is required.');
  const parts = []; for (const d of prepared(decisions)) for (const r of d.observations) for (const inp of [r.a, r.b].filter(Boolean)) { const s = forward(model.weights, inp); parts.push(...s[1].map(v => Number(v > 0)), ...s[2].map(v => Number(v > 0)), 0); }
  return parts.join('');
}
export function fitImagePersonalizer(initialModel, train, validation, { epochs = 20, batchSize = 8, maxMilliseconds = 20000, outputOnly = false, learningRate = PERSONALIZER_FIT_DEFAULTS.learningRate, regularization = PERSONALIZER_FIT_DEFAULTS.regularization, patience = PERSONALIZER_FIT_DEFAULTS.patience, minimumImprovement = PERSONALIZER_FIT_DEFAULTS.minimumImprovement, maximumGradientNorm = PERSONALIZER_FIT_DEFAULTS.maximumGradientNorm, checkpoint = 'validation', progress = () => {}, observeEpoch = () => {} } = {}) {
  if (!isCurrentPersonalizer(initialModel) || !train.length || !validation.length) throw new Error('Fitting requires a current model and nonempty training/validation decisions.');
  if (!Number.isInteger(epochs) || epochs < 1 || !Number.isInteger(batchSize) || batchSize < 1 || !(learningRate > 0) || !Number.isFinite(learningRate) || !(regularization >= 0) || !Number.isFinite(regularization) || !(maxMilliseconds > 0) || !(patience > 0) || !(maximumGradientNorm > 0) || !Number.isFinite(maximumGradientNorm) || !['validation', 'last'].includes(checkpoint)) throw new Error('Invalid fitting hyperparameters.');
  const model = clone(initialModel); model.weights = Float32Array.from(model.weights);
  const init = Float32Array.from(model.weights), mom = new Float32Array(init.length), v = new Float32Array(init.length), training = prepared(train);
  if (!training.length) throw new Error('No usable training observations.');
  const { beta1, beta2, epsilon } = PERSONALIZER_FIT_DEFAULTS, start = performance.now();
  let step = 0, best = evaluatePersonalizer(model, validation).loss, bestW = Float32Array.from(init), stale = 0, bestEpoch = 0, epochsRun = 0, clippedSteps = 0, maxObsNorm = 0;
  observeEpoch(model, { epoch: 0, validationLoss: best, selectedEpoch: bestEpoch });
  for (let epoch = 0; epoch < epochs && performance.now() - start < maxMilliseconds; epoch++) {
    let epMaxNorm = 0, epClipped = 0; const ordered = [...training.slice(epoch % training.length), ...training.slice(0, epoch % training.length)];
    for (let off = 0; off < ordered.length && performance.now() - start < maxMilliseconds;) {
      const rem = ordered.length - off, end = rem > batchSize && rem < batchSize + Math.ceil(batchSize / 2) ? ordered.length : Math.min(ordered.length, off + batchSize);
      const grad = batchGradient(model, ordered.slice(off, end)); off = end;
      let sq = 0; for (let i = outputOnly ? offsets[2] : 0; i < grad.length; i++) { grad[i] += regularization * (model.weights[i] - init[i]); sq += grad[i] * grad[i]; }
      const norm = Math.sqrt(sq); if (!Number.isFinite(norm)) throw new Error('Nonfinite gradient; candidate discarded.');
      maxObsNorm = Math.max(maxObsNorm, norm); epMaxNorm = Math.max(epMaxNorm, norm);
      const scale = norm > maximumGradientNorm ? maximumGradientNorm / norm : 1; if (scale < 1) { clippedSteps++; epClipped++; }
      step++;
      for (let i = outputOnly ? offsets[2] : 0; i < grad.length; i++) { const g = grad[i] * scale; mom[i] = beta1 * mom[i] + .1 * g; v[i] = beta2 * v[i] + .001 * g * g; model.weights[i] -= learningRate * (mom[i] / (1 - beta1 ** step)) / (Math.sqrt(v[i] / (1 - beta2 ** step)) + epsilon); }
    }
    const validationLoss = evaluatePersonalizer(model, validation).loss;
    if (validationLoss < best - minimumImprovement) { best = validationLoss; bestW = Float32Array.from(model.weights); bestEpoch = epoch + 1; stale = 0; } else stale++;
    epochsRun = epoch + 1; const state = { epoch: epochsRun, epochs, validationLoss, selectedEpoch: bestEpoch, maximumGradientNorm: epMaxNorm, clippedSteps: epClipped };
    progress(state); observeEpoch(model, state); if (stale >= patience) break;
  }
  if (checkpoint === 'validation') model.weights = bestW;
  return { model, bestEpoch, epochsRun, steps: step, elapsedMs: performance.now() - start, checkpoint, maximumObservedGradientNorm: maxObsNorm, clippedSteps, stoppedBy: stale >= patience ? 'early-stopping' : epochsRun >= epochs ? 'epochs' : 'time-budget' };
}
export function trainImagePersonalizer(records, incumbent = null, { epochs = IMAGE_TRAINING_RECIPE.epochs, batchSize = IMAGE_TRAINING_RECIPE.batchSize, maxMilliseconds = IMAGE_TRAINING_RECIPE.maxMilliseconds, learningRate = IMAGE_TRAINING_RECIPE.learningRate, regularization = IMAGE_TRAINING_RECIPE.regularization, maximumGradientNorm = IMAGE_TRAINING_RECIPE.maximumGradientNorm, patience = IMAGE_TRAINING_RECIPE.patience, minimumImprovement = IMAGE_TRAINING_RECIPE.minimumImprovement, checkpoint = IMAGE_TRAINING_RECIPE.checkpoint, initialization = null, outputOnly = IMAGE_TRAINING_RECIPE.outputOnly, task = 'preference', datasetPartitions = null, returnCandidate = false, progress = () => {}, observeEpoch = () => {} } = {}) {
  if (!['semantic', 'preference'].includes(task)) throw new Error('Unknown image training task.');
  if (datasetPartitions != null && task !== 'semantic') throw new Error('Explicit dataset partitions are available only for semantic training.');
  if (incumbent?.role && incumbent.role !== task) return { accepted: false, reason: 'Semantic and personal training models must remain separate.' };
  if (incumbent && !isCurrentPersonalizer(incumbent)) return { accepted: false, reason: 'Previous scoring architecture cannot initialize a current model.' };
  const split = datasetPartitions == null ? splitImageDecisions(records.filter(r => (r.task || 'preference') === task)) : semanticDatasetPartitions(records.filter(r => (r.task || 'preference') === task), datasetPartitions);
  const report = { version: PERSONALIZER_VERSION, task, partitionUnit: split.partitionUnit, decisions: split.decisions, meanings: split.meanings };
  if (split.train.length < 24 || split.validation.length < 8 || split.test.length < 12) return { ...report, accepted: false, reason: 'Waiting for enough independent saved choices for validation.' };
  const heldIds = new Set([...split.validation, ...split.test].map(d => d.id));
  if ([...(incumbent?.trainingDecisionIds || []), ...(incumbent?.validationDecisionIds || []), ...(incumbent?.testDecisionIds || [])].some(id => heldIds.has(id))) return { ...report, accepted: false, reason: 'Waiting for later choices unseen by the current model.' };
  let seed = task === 'preference' && initialization?.role === 'semantic' ? createPreferencePersonalizer(initialization) : initialization;
  if (seed?.genericValidation?.accepted === false || (seed?.role && seed.role !== task)) seed = null;
  let model = isCurrentPersonalizer(incumbent) ? clone(incumbent) : isCurrentPersonalizer(seed) ? clone(seed) : createPersonalizer();
  model.role = task; if (task === 'semantic') { delete model.semanticBase; delete model.pretrained; } model.weights = Float32Array.from(model.weights);
  const trainOutputOnly = outputOnly ?? (task === 'preference' && Boolean(model.pretrained)), recipe = { epochs, batchSize, maxMilliseconds, learningRate, regularization, maximumGradientNorm, patience, minimumImprovement, checkpoint, outputOnly: trainOutputOnly };
  let selected = null, selectedEpoch = 0, bestMatches = -1, bestLoss = Infinity;
  const fitted = fitImagePersonalizer(model, split.train, split.validation, { ...recipe, progress, observeEpoch: (cur, st) => {
    const val = evaluatePersonalizer(cur, split.validation), m = val.rows.filter(r => r.accuracy >= 1 - 1e-12 && r.rejectedAboveThreshold === 0).length;
    if (m > bestMatches || (m === bestMatches && val.loss < bestLoss - 1e-12)) { selected = { ...cur, weights: Float32Array.from(cur.weights) }; selectedEpoch = st.epoch; bestMatches = m; bestLoss = val.loss; }
    observeEpoch(cur, { ...st, rankingSelectedEpoch: selectedEpoch });
  } });
  model = selected || fitted.model; Object.assign(model, { trainingRecipe: recipe, selectedEpoch, epochsRun: fitted.epochsRun, checkpointSelection: 'validation-ranking-then-loss', maximumObservedGradientNorm: fitted.maximumObservedGradientNorm, clippedSteps: fitted.clippedSteps });
  const result = imageModelAcceptance(model, incumbent, split.test);
  if (!result.accepted) return { ...report, ...result, ...(returnCandidate ? { candidate: { ...model, trainingDecisionIds: split.train.map(d => d.id) }, lastCandidate: fitted.model } : {}) };
  const strip = m => ({ ...m, rows: undefined });
  Object.assign(model, { revision: (incumbent?.revision || 0) + 1, trainedAt: new Date().toISOString(), trainingDecisionIds: split.train.map(d => d.id), validationDecisionIds: split.validation.map(d => d.id), testDecisionIds: split.test.map(d => d.id), personalizationMode: trainOutputOnly ? 'output-only' : 'full-head', validation: { ...result, before: strip(result.before), after: strip(result.after), baseline: strip(result.baseline), semanticBaseline: strip(result.semanticBaseline) } });
  return { ...report, ...result, model, ...(returnCandidate ? { lastCandidate: fitted.model } : {}) };
}

const historySig = records => JSON.stringify(activeImageExamples(records).map(r => [r.id, r.updatedAt]).sort());
export class ImagePersonalizerTraining {
  constructor(persistence, { pretrained = async () => null } = {}) { Object.assign(this, { persistence, pretrained, timer: null, active: null, worker: null, generation: 0, report: null }); }
  async personal() { const h = this.persistence.imageHistory; await h.ready; const m = await h.model(); return isCurrentPersonalizer(m) && m.role !== 'semantic' && (m.resetAt || '') === h.resetAt ? m : null; }
  async semantic() { const m = (await this.pretrained())?.getPretrainedImageModel?.(); return isValidatedSemanticModel(m) ? m : null; }
  async current() { const m = await this.personal() || await this.semantic(), ph = await this.persistence.imageHistory.readState?.('invariantHead'), h = validInvariantHead(ph) ? ph : getPretrainedInvariantHead(); return validInvariantHead(h) ? { ...(m || createPersonalizer()), invariantOnly: !m, wInv: h } : m; }
  request() { clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = null; void this.train().catch(() => {}); }, 30000); this.timer.unref?.(); }
  stop() { clearTimeout(this.timer); this.timer = null; this.generation++; this.cancel?.(); this.worker?.terminate(); this.worker = null; }
  async train(options = {}) {
    if (this.active) return this.active;
    if (typeof Worker === 'undefined') return { accepted: false, reason: 'Background training is unavailable on this device.' };
    return this.active = (async () => {
      const gen = this.generation, records = await this.persistence.getImageEvents(), before = historySig(records), model = await this.personal();
      const initialization = model ? null : createPreferencePersonalizer(await this.semantic()), resetAt = this.persistence.imageHistory.resetAt, invariantIncumbent = await this.persistence.imageHistory.readState?.('invariantHead');
      if (gen !== this.generation) return { accepted: false, reason: 'Training cancelled.' };
      const result = await new Promise((res, rej) => {
        const w = new Worker(new URL('../ml/imageTrainer.worker.js', import.meta.url), { type: 'module' }); this.worker = w;
        const fin = () => { clearTimeout(t); w.terminate(); if (this.worker === w) this.worker = null; this.cancel = null; };
        const t = setTimeout(() => { fin(); rej(new Error('Photo preferences could not finish updating.')); }, 45000);
        this.cancel = () => { fin(); res({ accepted: false, reason: 'Training cancelled.' }); };
        w.onmessage = ({ data }) => { if (!data.progress) { fin(); data.error ? rej(new Error(data.error)) : res(data.result); } };
        w.onmessageerror = w.onerror = () => { fin(); rej(new Error('Photo preferences could not be updated.')); };
        try { w.postMessage({ records, model, invariantIncumbent, initialization, options: { ...IMAGE_TRAINING_RECIPE, ...options, maxMilliseconds: Math.min(Number(options.maxMilliseconds) || MOBILE_IMAGE_TRAINING_BUDGET_MS, MOBILE_IMAGE_TRAINING_BUDGET_MS), task: 'preference' } }); }
        catch (err) { fin(); rej(err); }
      });
      this.report = result;
      const unchanged = async () => gen === this.generation && resetAt === this.persistence.imageHistory.resetAt && before === historySig(await this.persistence.getImageEvents());
      if (result.invariant?.accepted && validInvariantHead(result.invariant.head) && await unchanged()) await this.persistence.imageHistory.writeState?.('invariantHead', result.invariant.head);
      if (result.accepted && (!isCurrentPersonalizer(result.model) || result.model.role !== 'preference')) return { accepted: false, reason: 'Only a separately validated personal preference model can replace personal weights.' };
      if (result.accepted) {
        const same = await unchanged(), active = await this.personal();
        if (gen !== this.generation) return { accepted: false, reason: 'Training cancelled.' };
        if (!same || (active?.revision || 0) !== (model?.revision || 0)) { this.request(); return { accepted: false, reason: 'Photo choices changed during training; candidate discarded.' }; }
        const ranking = imageRankingAcceptance(result); if (!ranking.accepted) return this.report = { ...result, accepted: false, reason: ranking.reason, ranking };
        await this.persistence.imageHistory.saveModel({ ...result.model, resetAt });
      }
      return result;
    })().finally(() => { this.active = null; });
  }
}
