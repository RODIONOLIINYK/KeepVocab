const parseMap = s => new Map(s.split('|').map(r => { const [k, ...v] = r.split(' '); return [k, v]; }));
const IRREGULAR_NOUNS = parseMap('child children|foot feet|goose geese|man men|mouse mice|person people|tooth teeth|woman women');
const IRREGULAR_VERBS = parseMap(
  'be am is are was were been being|begin begins began begun beginning|break breaks broke broken breaking|bring brings brought bringing|'
  + 'buy buys bought buying|come comes came coming|do does did done doing|drink drinks drank drunk drinking|drive drives drove driven driving|'
  + 'eat eats ate eaten eating|fall falls fell fallen falling|feel feels felt feeling|find finds found finding|fly flies flew flown flying|'
  + 'forget forgets forgot forgotten forgetting|get gets got gotten getting|give gives gave given giving|go goes went gone going|'
  + 'grow grows grew grown growing|have has had having|keep keeps kept keeping|know knows knew known knowing|leave leaves left leaving|'
  + 'make makes made making|meet meets met meeting|read reads reading|run runs ran running|say says said saying|see sees saw seen seeing|'
  + 'send sends sent sending|sit sits sat sitting|speak speaks spoke spoken speaking|take takes took taken taking|teach teaches taught teaching|'
  + 'tell tells told telling|think thinks thought thinking|wear wears wore worn wearing|win wins won winning|write writes wrote written writing'
);
const STRESSED = new Set('admit commit compel control defer infer occur permit prefer refer regret submit'.split(' '));
const norm = v => String(v || '').trim().toLocaleLowerCase().replace(/[’]/g, "'").replace(/^to\s+/, '').replace(/\s+/g, ' ');
const isCvc = v => /^[a-z]*[^aeiou][aeiou][^aeiouwxy]$/.test(v) && (v.match(/[aeiouy]+/g) || []).length === 1;
const third = b => /[^aeiou]y$/.test(b) ? `${b.slice(0, -1)}ies` : /(?:s|x|z|ch|sh|o)$/.test(b) ? `${b}es` : `${b}s`;
const past = b => /e$/.test(b) ? `${b}d` : /[^aeiou]y$/.test(b) ? `${b.slice(0, -1)}ied` : /c$/.test(b) ? `${b}ked` : (isCvc(b) || STRESSED.has(b)) ? `${b}${b.at(-1)}ed` : `${b}ed`;
const ing = b => /ie$/.test(b) ? `${b.slice(0, -2)}ying` : /c$/.test(b) ? `${b}king` : (/[^e]e$/.test(b) && !/(?:ee|ye|oe)$/.test(b)) ? `${b.slice(0, -1)}ing` : (isCvc(b) || STRESSED.has(b)) ? `${b}${b.at(-1)}ing` : `${b}ing`;
const nounForms = b => { const pl = IRREGULAR_NOUNS.get(b) || [third(b)]; return [b, ...pl, `${b}'s`, ...pl.map(f => `${f}${f.endsWith('s') ? "'" : "'s"}`)]; };
const verbForms = b => IRREGULAR_VERBS.has(b) ? [b, ...IRREGULAR_VERBS.get(b)] : [b, third(b), past(b), ing(b)];
const adjForms = b => /[^aeiou]y$/.test(b) ? [b, `${b.slice(0, -1)}ier`, `${b.slice(0, -1)}iest`] : /e$/.test(b) ? [b, `${b}r`, `${b}st`] : isCvc(b) ? [b, `${b}${b.at(-1)}er`, `${b}${b.at(-1)}est`] : [b, `${b}er`, `${b}est`];

function inflect(base, pos) {
  const tokens = base.split(' ');
  if (tokens.length === 1) return [...nounForms(base), ...verbForms(base), ...adjForms(base)];
  const i = /verb/.test(pos) ? 0 : tokens.length - 1;
  return (/verb/.test(pos) ? verbForms(tokens[i]) : nounForms(tokens[i])).map(f => tokens.map((t, j) => j === i ? f : t).join(' '));
}

export function targetWordForms(word) {
  const base = norm(typeof word === 'string' ? word : word?.word);
  if (!base) return [];
  const pos = norm(typeof word === 'string' ? '' : word?.partOfSpeech);
  const supplied = typeof word === 'object' && word ? [word.lemma, ...(Array.isArray(word.acceptedForms) ? word.acceptedForms : [])] : [];
  return [...new Set([...inflect(base, pos), ...supplied.map(norm).filter(Boolean)])].sort((a, b) => b.length - a.length);
}

function formsPattern(word) {
  const alts = targetWordForms(word).map(f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]").replace(/\s+/g, '\\s+'));
  return alts.length ? new RegExp(`(^|[^\\p{L}\\p{M}\\p{N}])(${alts.join('|')})(?=$|[^\\p{L}\\p{M}\\p{N}])`, 'iu') : null;
}

export const sentenceUsesTargetForm = (sentence, word) => formsPattern(word)?.test(String(sentence || '').replace(/[’]/g, "'")) || false;
export const replaceTargetWordForm = (sentence, word, replacement = '________') => {
  const p = formsPattern(word);
  return p ? String(sentence || '').replace(p, (_, prefix) => `${prefix}${replacement}`) : String(sentence || '');
};
