import { sentenceUsesTargetForm } from '../utils/wordForms.js?v=18908';

const STOP_WORDS = new Set('about after again also another being could does from have into more most other person someone something that their there these they this those very what when where which while with would'.split(' '));
const UNSUITABLE = /\b(fuck|fucking|goddamn|bitch|bastard|racial|nigger|fat idiot)\b/i;
const SENSE_PROFILES = [
  { definition: /\b(tempo|meter|musical passage|rhythm)\b/i, supports: /\b(tempo|meter|music|musical|rhythm|passage|orchestra|melody|chord|beat|composition)\b/i, conflicts: /\b(augmented reality|virtual objects?|superimposed|real world)\b/i,
    replacement: w => (normalize(w) === 'augment' ? 'The composer augmented the theme, lengthening its rhythm into a slower, statelier passage.' : '') },
  { definition: /\b(financial institution|holds money|lends money|lender)\b/i, supports: /\b(money|deposit|loan|financial|account|cash|lender|savings)\b/i, conflicts: /\b(river|shore|stream|water|embankment)\b/i },
  { definition: /\b(land beside|river bank|shore|embankment)\b/i, supports: /\b(river|shore|stream|water|embankment)\b/i, conflicts: /\b(deposit|loan|financial|account|savings)\b/i }
];

const normalize = v => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}' -]+/gu, ' ').replace(/\s+/g, ' ').trim();
const senseProfile = sense => SENSE_PROFILES.find(p => p.definition.test(String(sense?.definition || ''))) || null;

export function isModernUsageExample(word, value) {
  if (typeof value !== 'string') return false;
  const sentence = value.replace(/\s+/g, ' ').trim(), count = sentence.split(/\s+/).filter(Boolean).length;
  if (count < 3 || count > 34 || sentence.length > 240 || /[ſ]|\b(?:VV[a-z]|vvho\b|vvas\b|vvoman\b|[Hh]ovvever\b)/.test(sentence) || (sentence.match(/\//g) || []).length > 1 || /[.!?][”"']?\s+[A-Z]/.test(sentence)) return false;
  const target = typeof word === 'string' ? { word } : { ...word };
  target.word = String(target.word || '').replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
  return sentenceUsesTargetForm(sentence, target);
}

export function hasExampleSenseConflict(_word, sense, sentence = sense?.example) {
  const text = String(sentence || '').trim(), profile = text && senseProfile(sense);
  return Boolean(profile && profile.conflicts.test(text) && !profile.supports.test(text));
}

export function sanitizeExistingExamples(word, senses) {
  return (senses || []).map(sense => {
    if (!hasExampleSenseConflict(word, sense)) return sense;
    const replacement = senseProfile(sense)?.replacement?.(word) || '';
    return { ...sense, example: replacement, exampleSourceUrl: '', exampleAttribution: replacement ? 'KeepVocab sense-checked example' : '', exampleLicense: '' };
  });
}

function exampleScore(candidate, sense, word, requireEvidence) {
  const text = String(candidate.text || '').trim(), escaped = normalize(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const norm = normalize(text), count = norm.split(' ').filter(Boolean).length;
  if (!text || !escaped || UNSUITABLE.test(text) || count < 4 || count > 20 || !new RegExp(`\\b${escaped}(?:s|es|ed|ing)?\\b`, 'i').test(norm)) return -Infinity;
  const profile = senseProfile(sense);
  if (profile?.conflicts.test(text) && !profile.supports.test(text)) return -Infinity;
  const tokens = [...new Set(normalize([sense.definition, ...(sense.synonyms || [])].join(' ')).split(' ').filter(t => t.length > 3 && !STOP_WORDS.has(t)))].slice(0, 12);
  let evidence = tokens.filter(t => norm.includes(t)).length;
  let score = 20 + (count >= 6 && count <= 14 ? 5 : 0) + (/^[A-Z].*[.!?]$/.test(text) ? 2 : 0) + (!candidate.is_unapproved ? 2 : 0) + evidence * 7;
  if (profile?.supports.test(text)) { evidence += 1; score += 14; }
  return (requireEvidence && !evidence) ? -Infinity : score - (/\b(Tom|Mary|John|Robert|Dan|Ziri)\b/.test(text) ? 3 : 0);
}

export function assignExamplesToSenses(word, senses, candidates) {
  const used = new Set(), cleaned = sanitizeExistingExamples(word, senses), requireEvidence = cleaned.length > 1;
  return cleaned.map(sense => {
    if (String(sense.example || '').trim()) return sense;
    const selected = (candidates || []).filter(c => !used.has(c.id))
      .map(c => ({ c, score: exampleScore(c, sense, word, requireEvidence) })).filter(i => Number.isFinite(i.score)).sort((a, b) => b.score - a.score)[0]?.c;
    if (!selected) return sense;
    used.add(selected.id);
    return { ...sense, example: String(selected.text || '').trim(), exampleSourceUrl: `https://tatoeba.org/en/sentences/show/${selected.id}`,
      exampleAttribution: selected.owner ? `${selected.owner} via Tatoeba` : 'Tatoeba', exampleLicense: selected.license || '' };
  });
}
