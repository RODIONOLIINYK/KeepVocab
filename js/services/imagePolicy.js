import { CLIP_TAG } from '../ml/clipConfig.js';

const exact = v => String(v || '').replace(/\s+/g, ' ').trim(), IMAGE_BUDGET_KEY = 'keepvocab_image_candidate_budget';
export const IMAGE_CANDIDATES_PER_SCENE = 3, IMAGE_REVIEW_BATCH_SIZE = 9, MAX_IMAGE_CANDIDATES = 9, INITIAL_IMAGE_CANDIDATES = 3;
export const IMAGE_SEMANTIC_FILTER = Object.freeze({ minimumSimilarity: 0.06327517532812867, closeContrastMargin: .02, candidatePoolSize: 9 });

export const passesImageSemanticGate = (sem, policy = IMAGE_SEMANTIC_FILTER) => Boolean(sem && Number.isFinite(sem.selected) && Number.isFinite(sem.unwanted)
  && sem.selected >= policy.minimumSimilarity && sem.selected > sem.unwanted
  && (sem.contrastSource === 'dictionary' || !Number.isFinite(sem.margin) || sem.margin >= 0)
  && (!Number.isFinite(policy?.maximumUnwanted) || sem.unwanted < policy.maximumUnwanted));

export function imageRankingAcceptance(result) {
  const agree = m => Array.isArray(m?.rows) && m.rows.length ? m.rows.filter(r => r.accuracy >= 1 - 1e-12 && r.rejectedAboveThreshold === 0).length / m.rows.length : null;
  const after = agree(result?.after), comps = [result?.before, result?.baseline, result?.semanticBaseline].filter(Boolean).map(agree);
  if (after === null || !comps.length || comps.some(v => v === null)) return { accepted: false, reason: 'Complete held-out image choices are required before promoting a model.' };
  const accepted = comps.every(v => after >= v - 1e-12);
  return { accepted, afterAgreement: after, comparatorAgreements: comps, reason: accepted ? 'Held-out first-choice ranking did not regress.' : 'Current model retained because held-out first-choice ranking regressed.' };
}
export function canAutoSelectImage(candidates) {
  const [first, ...others] = candidates || [], ml = first?.ml;
  const ok = i => [i.ml.selected, i.ml.margin, i.ml.unwanted, i.ml.score].every(Number.isFinite);
  return Boolean(first?.url && !ml?.belowThreshold && !ml?.uncertain && ml?.model === CLIP_TAG && typeof ml.sense === 'string' && ml.sense && others.length
    && ok(first) && others.every(i => i?.url && i.ml?.model === CLIP_TAG && ml.sense === i.ml.sense && ok(i))
    && ml.selected >= 0.3 && (ml.contrast === null ? ml.selected >= 0.38 : ml.margin >= 0.08) && ml.unwanted < 0.2 && ml.score - Math.max(...others.map(i => i.ml.score)) >= 0.04);
}
export function isUncertainImageMatch(candidates) {
  const [first, ...others] = candidates || [], ml = first?.ml;
  if (!first?.url || !ml || ml.model !== CLIP_TAG) return { uncertain: true, reason: 'Unscored candidate pool.', topMargin: 0 };
  const second = others.length ? Math.max(...others.map(i => Number(i?.ml?.score) || -Infinity)) : -Infinity;
  const topMargin = Number.isFinite(second) ? (Number(ml.score) || 0) - second : 0, prefDist = Math.abs((Number(ml.preference) || 0.5) - 0.5), auto = canAutoSelectImage(candidates);
  const uncertain = Boolean(!auto || ml.uncertain || topMargin < 0.055 || (ml.contrast !== null && Number(ml.margin) < 0.09) || (prefDist < 0.18 && Number(ml.selected) < 0.36));
  const reason = !auto ? 'Below automatic selection confidence.' : topMargin < 0.055 ? 'Top two photos have nearly tied scores.' : (ml.contrast !== null && Number(ml.margin) < 0.09) ? 'Close to a competing meaning contrast.' : prefDist < 0.18 ? 'Near the learned preference boundary.' : 'Confident match.';
  return { uncertain, reason, topMargin };
}
const sameImage = (a, b) => Boolean(a?.url && b?.url && (a.url === b.url || (a.sourceUrl && a.sourceUrl === b.sourceUrl)));
export function imageChoiceLabels(word, selected, viewed = []) {
  if (!selected?.url) return [];
  const alts = [];
  for (const img of viewed || []) { if (img?.url && !sameImage(img, selected) && !alts.some(i => sameImage(i, img)) && alts.push(img) === 3) break; }
  const decisionId = globalThis.crypto?.randomUUID?.() || `choice-${Date.now()}-${Math.random()}`;
  return [{ word, action: 'good', image: selected, decisionId }, ...alts.map(image => ({ word, action: 'less-preferred', image, preferredImage: selected, decisionId }))];
}
export const imageReplacementLabels = (word, previous, selected) => imageChoiceLabels(word, selected, previous?.url ? [previous] : []);

export function imageCandidateBudget(o = {}) {
  let saved; try { saved = (o.storage === undefined ? globalThis.localStorage : o.storage)?.getItem(IMAGE_BUDGET_KEY); } catch {}
  const v = Number(o.imageCandidateBudget ?? saved);
  return [3, 6, 9].includes(v) ? v : 3;
}
export function saveImageCandidateBudget(v, storage = globalThis.localStorage) {
  if (![3, 6, 9].includes(Number(v))) throw new Error('Choose 3, 6, or 9 images.');
  storage?.setItem(IMAGE_BUDGET_KEY, String(v));
}
export const imageSceneCount = o => imageCandidateBudget(o) / IMAGE_CANDIDATES_PER_SCENE;
export function imageCandidateBudgets(promptCount, page = 1, limit = MAX_IMAGE_CANDIDATES, perPrompt = IMAGE_CANDIDATES_PER_SCENE) {
  const count = Number.isFinite(Number(promptCount)) ? Math.max(0, Math.floor(Number(promptCount))) : 0;
  if (!count) return [];
  const total = Math.min(MAX_IMAGE_CANDIDATES, Math.max(1, Math.floor(Number(limit) || MAX_IMAGE_CANDIDATES)), count * perPrompt);
  const base = Math.floor(total / count), budgets = Array(count).fill(base), start = (Number.isFinite(Number(page)) ? Math.max(1, Math.floor(Number(page) || 1)) - 1 : 0) % count;
  for (let i = 0; i < total - base * count; i++) budgets[(start + i) % count]++;
  return budgets;
}
export function imageEvaluationCandidates(candidates, page = 1, limit = MAX_IMAGE_CANDIDATES, perPrompt = IMAGE_CANDIDATES_PER_SCENE) {
  const cap = Math.min(MAX_IMAGE_CANDIDATES, Math.max(1, Math.floor(Number(limit) || MAX_IMAGE_CANDIDATES))), seen = new Set();
  const unique = candidates.filter(img => img?.url && !seen.has(img.url) && seen.add(img.url)), groups = new Map();
  for (const img of unique) { const p = img.visualScene || img.searchQuery || ''; (groups.get(p) || groups.set(p, []).get(p)).push(img); }
  if (unique.length <= cap && [...groups.values()].every(g => g.length <= perPrompt)) return unique;
  if (groups.size === 1 && groups.has('')) return unique.slice(0, cap);
  const buckets = [...groups.values()], budgets = imageCandidateBudgets(buckets.length, page, cap, perPrompt), out = [];
  for (let row = 0; row < perPrompt; row++) buckets.forEach((b, i) => { if (row < budgets[i] && b[row]) out.push(b[row]); });
  return out;
}
export const normalizeImageQuery = v => exact(v).toLowerCase().replace(/[^\p{L}\p{N}' -]+/gu, ' ').replace(/\s+/g, ' ').trim();
export function fallbackImageSearchPlan(word, perQuery = IMAGE_CANDIDATES_PER_SCENE) {
  const count = Math.min(40, Math.max(1, Math.floor(Number(perQuery) || IMAGE_CANDIDATES_PER_SCENE)));
  return [{ kind: 'word', prompt: exact(word?.word) }, { kind: 'meaning', prompt: exact(word?.sourceDefinition || word?.definition) }]
    .filter(i => i.prompt).map(i => ({ ...i, query: normalizeImageQuery(i.prompt), candidateBudget: count }));
}
export const hasGeminiSceneDescription = r => r?.source === 'gemini' && Array.isArray(r.scenes) && r.scenes.some(s => exact(s));
