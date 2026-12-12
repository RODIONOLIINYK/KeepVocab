import { CLIP_TAG, CLIP_DIMENSION } from '../ml/clipConfig.js';
import { cosine, dot, fnv1a, normalizedVector, sigmoid } from './imagePreferences.js';
import { meaningComparisonText } from './meaningText.js';

export const logistic = sigmoid;
const isUnitVector = v => Array.isArray(v) && v.length === CLIP_DIMENSION && v.every(Number.isFinite) && Math.abs(Math.hypot(...v) - 1) < .02;

export function fitLogisticHead(rows, labels, { prior = [], bias = 0, regularization = 3, epochs = 300, sampleWeights = null, balanceClasses = true, effectiveSampleCount = rows.length } = {}) {
  if (!rows.length || rows.length !== labels.length) return null;
  const dim = rows[0].length, pos = labels.reduce((a, b) => a + b, 0), mass = sampleWeights || labels.map(() => 1);
  if (pos < 2 || labels.length - pos < 2 || rows.some(r => r.length !== dim || r.some(x => !Number.isFinite(x))) || labels.some(y => y !== 0 && y !== 1) || mass.length !== rows.length || mass.some(x => !Number.isFinite(x) || x <= 0)) return null;
  const total = mass.reduce((s, x) => s + x, 0), posMass = labels.reduce((s, y, i) => s + (y ? mass[i] : 0), 0), negMass = total - posMass;
  const mean = Array.from({ length: dim }, (_, j) => rows.reduce((s, r, i) => s + mass[i] * r[j], 0) / total);
  const scale = mean.map((mu, j) => Math.max(.02, Math.sqrt(rows.reduce((s, r, i) => s + mass[i] * (r[j] - mu) ** 2, 0) / total)));
  const initial = scale.map((s, j) => (prior[j] || 0) * s), weights = [...initial], initialBias = bias + mean.reduce((s, mu, j) => s + mu * (prior[j] || 0), 0);
  let intercept = initialBias;
  const norm = rows.map(r => r.map((x, j) => (x - mean[j]) / scale[j]));
  for (let epoch = 0; epoch < epochs; epoch++) {
    const grad = weights.map((w, j) => regularization * (w - initial[j]) / effectiveSampleCount);
    let gb = regularization * (intercept - initialBias) / effectiveSampleCount;
    for (let i = 0; i < rows.length; i++) {
      const x = norm[i], y = labels[i], err = (sigmoid(intercept + dot(weights, x)) - y) * mass[i] / (balanceClasses ? 2 * (y ? posMass : negMass) : total);
      for (let j = 0; j < dim; j++) grad[j] += err * x[j]; gb += err;
    }
    for (let j = 0; j < dim; j++) weights[j] -= .08 * grad[j]; intercept -= .08 * gb;
  }
  return { weights, bias: intercept, mean, scale, sampleCount: rows.length };
}
export const validLogisticHead = (h, d) => Boolean(h && Number.isFinite(h.bias) && ['weights', 'mean', 'scale'].every(k => Array.isArray(h[k]) && h[k].length === d && h[k].every(Number.isFinite)) && h.scale.every(x => x > 0));
export const logisticScore = (h, f) => sigmoid(h.bias + h.weights.reduce((s, w, j) => s + w * (f[j] - h.mean[j]) / h.scale[j], 0));
export const logisticPrior = h => ({ prior: h.weights.map((w, j) => w / h.scale[j]), bias: h.bias - h.weights.reduce((s, w, j) => s + w * h.mean[j] / h.scale[j], 0) });

export function validateLearnedHead(rows, { group, fit, score, baseline, rankingGroup, minimumGroups = 5 } = {}) {
  const groups = [...new Set(rows.map(group))].sort();
  if (groups.length < minimumGroups) return { accepted: false, reason: 'Waiting for more independently labeled words.' };
  const fold = r => fnv1a(group(r)) % 5, training = rows.filter(r => fold(r) < 3), held = rows.filter(r => fold(r) >= 3), head = fit(training);
  if (!head || held.filter(r => r.label === 1).length < 2 || held.filter(r => r.label === 0).length < 2) return { accepted: false, reason: 'Both labels are needed in training and held-out words.' };
  const loss = sc => held.reduce((s, r) => s - Math.log(r.label ? Math.max(1e-6, Math.min(1 - 1e-6, sc(r))) : 1 - Math.max(1e-6, Math.min(1 - 1e-6, sc(r)))) / held.length, 0);
  const before = loss(baseline), after = loss(r => score(head, r));
  if (!Number.isFinite(after) || after >= before - .001) return { accepted: false, reason: 'The learned head did not improve on held-out words.', before, after };
  if (rankingGroup) {
    const choices = new Map();
    for (const r of held) { const k = rankingGroup(r); (choices.get(k) || choices.set(k, []).get(k)).push(r); }
    let beforeTop1 = 0, afterTop1 = 0, galleries = 0;
    for (const items of choices.values()) {
      if (!items.some(r => r.label === 1) || !items.some(r => r.label === 0)) continue;
      galleries++; beforeTop1 += [...items].sort((a, b) => baseline(b) - baseline(a))[0].label; afterTop1 += [...items].sort((a, b) => score(head, b) - score(head, a))[0].label;
    }
    if (galleries < 2 || afterTop1 < beforeTop1) return { accepted: false, reason: 'Held-out first-choice image ranking did not improve safely.', before, after, galleries, beforeTop1, afterTop1 };
  }
  return { accepted: true, head, before, after, trainingCount: training.length, heldOutCount: held.length, groups: groups.length, validation: 'group-held-out-log-loss', trainingGroups: [...new Set(training.map(group))] };
}

export const INVARIANT_HEAD_VERSION = 'multi-view-invariant-12-v1';
export const INVARIANT_FEATURES = ['meaningFull', 'meaningCrop', 'meaningBlend', 'sceneFull', 'sceneCrop', 'sceneBlend', 'sceneCropDelta', 'meaningCropDelta', 'contrastMarginBlend', 'contrastMarginCrop', 'unwantedMinusSelected', 'backgroundProjection'];
export const validRankingEvidence = e => Boolean(e?.encoder === CLIP_TAG && ['full', 'crop', 'meaning', 'scene', 'unwanted'].every(k => isUnitVector(e[k])) && (e.contrast === null || isUnitVector(e.contrast)));
export const validInvariantHead = h => Boolean(h?.version === INVARIANT_HEAD_VERSION && h.encoder === CLIP_TAG && h.dimension === CLIP_DIMENSION
  && Array.isArray(h.uBg) && h.uBg.length === CLIP_DIMENSION && h.uBg.every(Number.isFinite) && (Math.hypot(...h.uBg) < 1e-8 || Math.abs(Math.hypot(...h.uBg) - 1) < .02)
  && Number.isFinite(h.backgroundStrength) && h.backgroundStrength >= 0 && h.backgroundStrength <= 1 && Array.isArray(h.fisherDiag) && h.fisherDiag.length === CLIP_DIMENSION && h.fisherDiag.every(x => x >= .75 && x <= 1.35) && validLogisticHead(h.scorer, 12));
export const cleanInvariantVector = (vec, h, alpha) => { const p = dot(vec, h.uBg), s = h.backgroundStrength ?? 1; return normalizedVector(vec.map((v, i) => (v - alpha * s * p * h.uBg[i]) * h.fisherDiag[i])); };
export function invariantFeatures(e, h = null) {
  const blend = normalizedVector(e.full.map((v, i) => .55 * v + .45 * e.crop[i]));
  const full = h ? cleanInvariantVector(e.full, h, .22) : e.full, crop = h ? cleanInvariantVector(e.crop, h, .08) : e.crop, mixed = h ? cleanInvariantVector(blend, h, .15) : blend;
  const df = cosine(full, e.meaning), dc = cosine(crop, e.meaning), db = cosine(mixed, e.meaning), sf = cosine(full, e.scene), sc = cosine(crop, e.scene), sb = cosine(mixed, e.scene);
  const sel = .35 * db + .65 * sb, margin = e.contrast ? sel - cosine(mixed, e.contrast) : 0, cropMargin = e.contrast ? .35 * dc + .65 * sc - cosine(crop, e.contrast) : 0;
  const bg = h ? (h.backgroundStrength ?? 1) * e.full.reduce((s, v, i) => s + (v - e.crop[i]) * h.uBg[i], 0) : 0;
  return [df, dc, db, sf, sc, sb, sc - sf, dc - df, margin, cropMargin, cosine(mixed, e.unwanted) - sel, bg];
}
export const invariantRankingScore = (h, e) => validInvariantHead(h) && validRankingEvidence(e) ? logisticScore(h.scorer, invariantFeatures(e, h)) : null;
export function fitInvariantHead(records, init = null) {
  const ex = records.filter(r => r.kind !== 'comparison' && [0, 1].includes(r.label) && validRankingEvidence(r.rankingEvidence));
  const pos = ex.filter(r => r.label === 1), neg = ex.filter(r => r.label === 0);
  if (pos.length < 2 || neg.length < 2) return null;
  const fg = neg.filter(r => r.feedbackReason === 'background'), mass = r => Number.isFinite(r.sampleWeight) && r.sampleWeight > 0 ? r.sampleWeight : 1;
  const fgMass = fg.reduce((s, r) => s + mass(r), 0), uBg = Array(CLIP_DIMENSION).fill(0);
  if (fg.length) {
    for (const r of fg) for (let j = 0; j < CLIP_DIMENSION; j++) uBg[j] += mass(r) * (r.rankingEvidence.full[j] - r.rankingEvidence.crop[j]) / fgMass;
    const n = Math.hypot(...uBg); if (n > 1e-8) for (let j = 0; j < CLIP_DIMENSION; j++) uBg[j] /= n;
  }
  const means = rows => {
    const sum = Array(CLIP_DIMENSION).fill(0), tot = rows.reduce((s, r) => s + mass(r), 0);
    for (const r of rows) { const e = r.rankingEvidence, bl = normalizedVector(e.full.map((v, j) => .55 * v + .45 * e.crop[j])); for (let j = 0; j < CLIP_DIMENSION; j++) sum[j] += mass(r) * bl[j] * e.scene[j] / tot; }
    return sum;
  };
  const pm = means(pos), nm = means(neg), indep = new Set(ex.map((r, i) => r.meaningId || r.context?.word || `example-${i}`)).size, shrink = indep / (indep + 40);
  const fisherDiag = pm.map((v, j) => Math.max(.75, Math.min(1.35, 1 + 18 * shrink * (v - nm[j])))), seeded = validInvariantHead(init);
  if (seeded) {
    const s = indep / (indep + 32);
    for (let j = 0; j < CLIP_DIMENSION; j++) fisherDiag[j] = s * fisherDiag[j] + (1 - s) * init.fisherDiag[j];
    if (!fg.length) for (let j = 0; j < CLIP_DIMENSION; j++) uBg[j] = init.uBg[j];
  }
  const foregroundCount = fg.length || (seeded ? init.foregroundCount : 0);
  const head = { version: INVARIANT_HEAD_VERSION, encoder: CLIP_TAG, dimension: CLIP_DIMENSION, uBg, fisherDiag, sampleCount: ex.length, independentMeanings: indep, foregroundCount, backgroundStrength: Math.min(1, foregroundCount / 12) };
  head.scorer = fitLogisticHead(ex.map(r => invariantFeatures(r.rankingEvidence, head)), ex.map(r => r.label), {
    ...(seeded ? logisticPrior(init.scorer) : { prior: [0, 0, 2.8, 0, 0, 5.2, 1.2, 0, 4.8, 0, -2, -1.2], bias: -1.6 }),
    sampleWeights: ex.map(mass), balanceClasses: !ex.some(r => r.samplingStratum), effectiveSampleCount: indep
  });
  return validInvariantHead(head) ? head : null;
}

export const EQUIVALENCE_HEAD_VERSION = 'meaning-equivalence-11-v1';
export const EQUIVALENCE_FEATURES = ['rawCosine', 'cleanCosine', 'contextCosine', 'contextCleanEnsemble', 'agreement', 'difference', 'meanAbsoluteDifference', 'jaccard', 'containment', 'headMatch', 'lengthRatio'];
export const validEquivalenceEvidence = e => Boolean(e?.encoder === CLIP_TAG && ['rawA', 'rawB', 'cleanA', 'cleanB', 'contextA', 'contextB'].every(k => isUnitVector(e[k])) && typeof e.definitionA === 'string' && typeof e.definitionB === 'string');
const eqTokens = s => meaningComparisonText(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter(t => t && !/^(a|an|the|to|of|and|or|be|is|that|which|with|for)$/.test(t));
export function equivalenceFeatures(e, head = null) {
  const raw = cosine(e.rawA, e.rawB), clean = cosine(e.cleanA, e.cleanB), ctx = cosine(e.contextA, e.contextB);
  let agr = 0, dif = 0, l1 = 0;
  for (let j = 0; j < CLIP_DIMENSION; j++) { const d = Math.abs(e.cleanA[j] - e.cleanB[j]); agr += (head?.wProd[j] || 0) * e.cleanA[j] * e.cleanB[j]; dif += (head?.wDiff[j] || 0) * d; l1 += d; }
  const a = eqTokens(e.definitionA), b = eqTokens(e.definitionB), sa = new Set(a), sb = new Set(b), sh = [...sa].filter(t => sb.has(t)).length;
  return [raw, clean, ctx, .4 * ctx + .6 * clean, 10 * agr, 10 * dif, l1 / CLIP_DIMENSION, sh / Math.max(1, new Set([...sa, ...sb]).size), sh / Math.max(1, Math.min(sa.size, sb.size)), Number(a.length > 0 && a[0] === b[0]), Math.min(a.length, b.length) / Math.max(1, a.length, b.length)];
}
export const validEquivalenceHead = h => Boolean(h?.version === EQUIVALENCE_HEAD_VERSION && h.encoder === CLIP_TAG && h.dimension === CLIP_DIMENSION && ['wProd', 'wDiff'].every(k => Array.isArray(h[k]) && h[k].length === CLIP_DIMENSION && h[k].every(Number.isFinite)) && validLogisticHead(h.scorer, 11));
export const equivalenceProbability = (h, e) => validEquivalenceHead(h) && validEquivalenceEvidence(e) ? logisticScore(h.scorer, equivalenceFeatures(e, h)) : null;
export function fitEquivalenceHead(pairs = [], init = null) {
  const rows = pairs.filter(p => [0, 1].includes(p.label) && validEquivalenceEvidence(p.evidence)), pos = rows.filter(p => p.label === 1), neg = rows.filter(p => p.label === 0);
  if (pos.length < 2 || neg.length < 2) return null;
  const means = grp => { const prod = Array(CLIP_DIMENSION).fill(0), diff = [...prod]; for (const { evidence: e } of grp) for (let j = 0; j < CLIP_DIMENSION; j++) { prod[j] += e.cleanA[j] * e.cleanB[j] / grp.length; diff[j] += Math.abs(e.cleanA[j] - e.cleanB[j]) / grp.length; } return { prod, diff }; };
  const pm = means(pos), nm = means(neg), head = { version: EQUIVALENCE_HEAD_VERSION, encoder: CLIP_TAG, dimension: CLIP_DIMENSION, wProd: pm.prod.map((v, j) => v - nm.prod[j]), wDiff: nm.diff.map((v, j) => v - pm.diff[j]), sampleCount: rows.length };
  if (validEquivalenceHead(init)) { const s = rows.length / (rows.length + 64); for (const k of ['wProd', 'wDiff']) head[k] = head[k].map((v, j) => s * v + (1 - s) * init[k][j]); }
  head.scorer = fitLogisticHead(rows.map(r => equivalenceFeatures(r.evidence, head)), rows.map(r => r.label), validEquivalenceHead(init) ? logisticPrior(init.scorer) : { prior: [2, 2, 0, 2, 0, 0, -2, 1, 1, .2, .2], bias: -6 });
  return validEquivalenceHead(head) ? head : null;
}
