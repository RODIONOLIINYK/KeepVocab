// Pure meaning text normalization and reference-model feature extraction (worker-safe).
export const MEANING_COMPARISON_VERSION = 'semantic-qualifiers-v2';
const MODIFIERS = new Set('chiefly mainly mostly usually often especially specifically commonly frequently sometimes occasionally generally typically largely primarily predominantly strictly loosely now also formerly originally'.split(' '));
const CONNECTORS = new Set(['or', 'and', '&', '/']);
const MULTIWORD = ['singular only', 'plural only', 'in the singular', 'in singular', 'in the plural', 'in plural', 'plurale tantum', 'singulare tantum', 'south african', 'new zealand', 'north america', 'north american', 'united states', 'northern england', 'southern england', 'northern irish', 'new england', 'southern us', 'non-count', 'non-standard'].sort((a, b) => b.length - a.length);
const TAGS = new Set([...'transitive intransitive ambitransitive ditransitive monotransitive reflexive reciprocal ergative impersonal pronominal copular auxiliary modal stative causative countable uncountable count noncount mass singular plural attributive attributively predicative predicatively postpositive noun verb adjective adverb pronoun preposition conjunction interjection determiner article numeral participle gerund prefix suffix us u.s. usa uk u.k. gb au nz ca ie za sg ph hk ame bre aus american british australian canadian irish scottish scots welsh indian caribbean jamaican philippine singaporean britain england scotland ireland australia canada commonwealth midlands cockney ulster appalachian midwest midwestern regional dialectal formal informal colloquial slang vulgar offensive taboo euphemistic jocular humorous facetious ironic derogatory pejorative disparaging literary poetic bookish elevated familiar casual nonstandard substandard proscribed rare uncommon'.split(' '), ...MULTIWORD]);

function isEditorial(segment) {
  const norm = segment.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm || TAGS.has(norm)) return true;
  let rest = norm; for (const p of MULTIWORD) rest = rest.replaceAll(p, ' __T__ ');
  let hasTag = false;
  for (const tok of rest.trim().split(/\s+/).filter(Boolean)) {
    if (tok === '__T__' || TAGS.has(tok)) hasTag = true;
    else if (!MODIFIERS.has(tok) && !CONNECTORS.has(tok)) return false;
  }
  return hasTag;
}
function filterBracket(open, inner, close) {
  if (!inner.trim()) return ' ';
  const segs = inner.split(/\s*[,;]\s*/), kept = segs.filter(s => !isEditorial(s));
  return !kept.length ? ' ' : kept.length === segs.length ? `${open}${inner}${close}` : `${open}${kept.map(s => s.trim()).filter(Boolean).join(', ')}${close}`;
}
export function meaningComparisonText(value) {
  const raw = String(value || ''), stack = [{ open: '', close: '', content: '' }];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(' || ch === '[') { stack.push({ open: ch, close: ch === '(' ? ')' : ']', content: '' }); continue; }
    if ((ch === ')' || ch === ']') && stack.length > 1 && stack.at(-1).close === ch) {
      const top = stack.pop(); stack.at(-1).content += filterBracket(top.open, top.content, ch); continue;
    }
    stack.at(-1).content += ch;
  }
  while (stack.length > 1) { const top = stack.pop(); stack.at(-1).content += top.open + top.content; }
  return stack[0].content.replace(/\s+/g, ' ').replace(/\s+([,;.!?])/g, '$1').trim();
}
export const meaningGlossText = v => meaningComparisonText(v).replace(/^(?:of|said of|used of)\s+[^:;.!?]+?(?::|,)(?=\s*(?:to|a|an|the|having|being|not)\b)\s*/i, '').trim();
export const meaningEmbeddingText = v => meaningComparisonText(v).toLowerCase();
export const meaningWords = v => meaningEmbeddingText(v).replaceAll('’', "'").match(/\p{L}+(?:'\p{L}+)*|\p{N}+(?:[.,]\p{N}+)*/gu) || [];
export function countMatchingMeaningWords(left, right) {
  const counts = new Uint32Array(right.length + 1);
  for (const w of left) {
    let prev = 0;
    for (let i = 1; i <= right.length; i++) { const above = counts[i]; counts[i] = w === right[i - 1] ? prev + 1 : Math.max(above, counts[i - 1]); prev = above; }
  }
  return counts[right.length];
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const norm = vals => { const n = Math.max(Math.hypot(...vals), 1e-12); return vals.map(v => v / n); };
const quantile = (vals, f) => { const s = [...vals].sort((a, b) => a - b), idx = (s.length - 1) * f, lo = Math.floor(idx), hi = Math.ceil(idx); return s[lo] + (s[hi] - s[lo]) * (idx - lo); };
export function referenceEmbedding(hidden, ids, mask, specialIds, colonId) {
  const pooled = Array(hidden[0].length).fill(0), valid = []; let count = 0;
  for (let i = 0; i < ids.length; i++) if (mask[i]) { count++; hidden[i].forEach((v, ax) => { pooled[ax] += v; }); if (!specialIds.has(ids[i])) valid.push(i); }
  if (!count) throw new Error('Empty meaning input.');
  const colon = ids.indexOf(colonId), after = valid.filter(i => i > colon), sel = after.length ? after : valid;
  return { pooled: norm(pooled.map(v => v / count)), tokens: sel.map(i => norm(hidden[i])), ids: sel.map(i => ids[i]) };
}
function tokenFeatures(a, b, scorer) {
  const cos = Math.max(-1, Math.min(1, dot(a.pooled, b.pooled)));
  if (!a.tokens.length || !b.tokens.length) return [cos, cos, cos, cos, 1];
  const ab = Array(a.tokens.length).fill(-Infinity), ba = Array(b.tokens.length).fill(-Infinity);
  a.tokens.forEach((l, i) => b.tokens.forEach((r, j) => { const s = dot(l, r); ab[i] = Math.max(ab[i], s); ba[j] = Math.max(ba[j], s); }));
  const wMean = (vals, ids) => { let sum = 0, tot = 0; for (let i = 0; i < vals.length; i++) { const w = scorer.idfLookup[ids[i]] ?? scorer.defaultIdf; sum += vals[i] * w; tot += w; } return sum / Math.max(1e-6, tot); };
  return [cos, (wMean(ab, a.ids) + wMean(ba, b.ids)) / 2, (Math.min(...ab) + Math.min(...ba)) / 2, (quantile(ab, .25) + quantile(ba, .25)) / 2, Math.min(ab.length, ba.length) / Math.max(ab.length, ba.length)];
}
export function referenceLengthFeatures(textA, textB, scaler) {
  if (typeof textA !== 'string' || typeof textB !== 'string') throw new Error('Full meaning texts are required for length features.');
  if (scaler?.mean?.length !== 2 || scaler?.std?.length !== 2 || !scaler.mean.every(Number.isFinite) || !scaler.std.every(v => Number.isFinite(v) && v > 0)) throw new Error('Invalid meaning length scaler.');
  const cw = t => (t.match(/[\p{L}\p{N}_]+(?:['’\-][\p{L}\p{N}_]+)*/gu) || []).length, ca = cw(textA), cb = cw(textB);
  return [Math.min(ca, cb), Math.max(ca, cb)].map((n, i) => Math.fround(Math.fround(Math.fround(Math.log1p(n)) - scaler.mean[i]) / scaler.std[i]));
}
export function referenceFeatures(a, b, scorer, textA, textB) {
  const f = tokenFeatures(a, b, scorer);
  if (scorer.variant === 'plus_log_min_max_words') f.push(...referenceLengthFeatures(textA, textB, scorer.lengthScaler));
  return f;
}
export function referenceProbability(features, scorer) {
  if (features.length !== scorer.weights.length || !features.every(Number.isFinite)) throw new Error('Invalid meaning feature vector.');
  return 1 / (1 + Math.exp(-(dot(features, scorer.weights) + scorer.bias)));
}
