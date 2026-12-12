// Fast dictionary lookup with a maintained Wiktionary source, a short fallback, and offline cache.
import { isModernUsageExample, sanitizeExistingExamples } from './exampleSearch.js?v=18908';
import { groupSimilarSenses } from './learningDefinitions.js?v=18908';
import { cacheEntryIsFresh, readObjectCache, writeRecentObjectCache } from '../utils/storageCache.js?v=18908';
import { getTranslationLanguage, normalizeTranslationLanguage } from './translationSettings.js?v=18908';

const PRIMARY_API = 'https://freedictionaryapi.com/api/v1/entries/en/', FALLBACK_API = 'https://api.datamuse.com/words';
const CACHE_KEY = 'keepvocab_dictionary_cache_v5', TRANS_API = 'https://api.mymemory.translated.net/get', TRANS_CACHE = 'keepvocab_ukrainian_translation_cache_v1';
const DAY_MS = 86_400_000, ENCODER = new TextEncoder(), PART_MAP = { n: 'noun', v: 'verb', adj: 'adjective', adv: 'adverb', u: 'word' };

export const TRANSLATION_LANGUAGE = 'uk';
export const hasUkrainianTranslation = v => typeof v === 'string' && /[\u0400-\u04ff]/u.test(v);
export const entryTranslationLanguage = (o = {}) => normalizeTranslationLanguage(o.translationLanguage ?? getTranslationLanguage(o.storage));

export async function runBoundedTranslations(items, { concurrency = 3, translate, getText, shouldContinue = () => true, shouldSkip = () => false, onTranslated }) {
  let next = 0, unavailable = false;
  const pending = new Map();
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!unavailable && shouldContinue() && next < items.length) {
      const item = items[next++];
      if (shouldSkip(item)) continue;
      const src = getText(item);
      try {
        if (!pending.has(src)) pending.set(src, Promise.resolve().then(() => translate(src)));
        const tr = await pending.get(src);
        if (hasUkrainianTranslation(tr)) onTranslated(item, tr.trim());
      } catch { unavailable = true; }
    }
  }));
}

export async function translateEnglishText(text, options = {}) {
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (!source) return '';
  const storage = options.entryCacheStorage ?? (options.storage === undefined ? globalThis.localStorage : options.storage), cached = readObjectCache(storage, TRANS_CACHE)[source];
  if (!options.force && cacheEntryIsFresh(cached, 30 * DAY_MS) && hasUkrainianTranslation(cached.data)) return cached.data;
  const fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
  try {
    if (!fetchImpl) throw new Error('Translation is unavailable.');
    const chunks = []; let chunk = '';
    for (const token of source.match(/\S+\s*/g) || []) {
      if (ENCODER.encode(token.trim()).length > 500) throw new Error('Translation segment is too long.');
      if (chunk && ENCODER.encode(chunk + token).length > 500) { chunks.push(chunk.trim()); chunk = ''; }
      chunk += token;
    }
    if (chunk) chunks.push(chunk.trim());
    const out = [];
    for (const seg of chunks) {
      const p = await requestJson(`${TRANS_API}?q=${encodeURIComponent(seg)}&langpair=en|uk`, fetchImpl, options.translationTimeoutMs || options.timeoutMs || 3200, options.signal);
      const tr = String(p?.responseData?.translatedText || '').trim();
      if (Number(p?.responseStatus) !== 200 || !hasUkrainianTranslation(tr)) throw new Error('No Ukrainian translation was returned.');
      out.push(tr);
    }
    const result = out.join(' '), updated = readObjectCache(storage, TRANS_CACHE);
    updated[source] = { cachedAt: Date.now(), data: result }; writeRecentObjectCache(storage, TRANS_CACHE, updated, 500);
    return result;
  } catch (error) { if (hasUkrainianTranslation(cached?.data)) return cached.data; throw error; }
}

const mapEntrySenses = (entry, fallbackToDef) => (Array.isArray(entry.senses) ? entry.senses : [entry]).map(s => ({
  ...s, translation: hasUkrainianTranslation(s.translation) ? s.translation.trim() : (fallbackToDef ? s.definition || '' : ''), translationLanguage: hasUkrainianTranslation(s.translation) ? TRANSLATION_LANGUAGE : 'en'
}));

export async function withUkrainianTranslations(entry, options = {}) {
  const translate = options.translate || translateEnglishText, senses = mapEntrySenses(entry, false);
  await runBoundedTranslations(senses, { concurrency: 3, translate: t => translate(t, options), getText: s => s.definition, shouldSkip: s => Boolean(s.translation), onTranslated: (s, t) => { s.translation = t; s.translationLanguage = TRANSLATION_LANGUAGE; } });
  return { ...entry, senses, ...senses[0] };
}

export async function withEntryTranslations(entry, options = {}) {
  if (entryTranslationLanguage(options) === TRANSLATION_LANGUAGE) return withUkrainianTranslations(entry, options);
  const senses = mapEntrySenses(entry, true);
  return { ...entry, senses, ...senses[0] };
}

export class DictionaryApiError extends Error { constructor(message, code, cause) { super(message, { cause }); this.name = 'DictionaryApiError'; this.code = code; } }

export function normalizeQuery(word) {
  const clean = String(word || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!clean) throw new DictionaryApiError('Enter a word to look up.', 'INVALID_WORD');
  if (clean.length > 100 || !/^[\p{L}'’\- ]+$/u.test(clean)) throw new DictionaryApiError('Use letters, spaces, apostrophes, or hyphens only.', 'INVALID_WORD');
  return clean;
}

const sourceLabels = v => (Array.isArray(v) ? v : v ? [v] : []).map(i => String(typeof i === 'object' ? i?.text || i?.name || '' : i).trim()).filter(Boolean);
const collectLabels = s => [...new Set([...sourceLabels(s.tags), ...sourceLabels(s.labels), ...sourceLabels(s.categories)])];
const isGroupingHeader = def => /^(?:\([^)]*\)\s*)*(?:terms|senses|meanings|uses) relating to\b/i.test(String(def || '').trim());
const stripGrammarTag = def => String(def || '').trim().replace(/^(?:\((?:countable|uncountable| countable or uncountable|uncountable or countable|transitive|intransitive|ambitransitive|ditransitive|reflexive|ergative|plural only|singular only|chiefly [a-z ]+|usually [a-z ]+)\)\s*)+/i, '').trim() || String(def || '').trim();
const sensePenalty = s => {
  const labels = (s.labels || []).join(' ').toLowerCase(), def = String(s.definition || '');
  return (/\b(?:obsolete|archaic|dated|historical)\b/.test(labels) ? 100 : 0)
    + (/\b(?:form-of|alt-of|inflection-of)\b/.test(labels) || /^(?:(?:alternative|obsolete|archaic|nonstandard) (?:form|spelling) of|(?:simple past|past participle|present participle|plural|comparative(?: form)?|superlative(?: form)?|inflection) of)\b/i.test(def) ? 80 : 0)
    + (/\b(?:rare|uncommon)\b/.test(labels) ? 30 : 0) + (/\b(?:technical|botany|zoology|chemistry|physics|mathematics|linguistics|medicine|anatomy)\b/.test(labels) ? 10 : 0)
    + (/\b(?:family|genus|order|suborder|phylum|class)\s+[A-Z][a-z]+(?:dae|nae|ales|formes|oidea)\b/.test(def) && !/\b(?:domesticated|house pet|commonly kept|everyday)\b/i.test(def) ? 12 : 0);
};

function distinctSenses(senses, word) {
  const seen = new Map(), cleaned = [];
  for (const s of senses) {
    const rawDef = String(s?.definition || '').trim();
    if (!rawDef || isGroupingHeader(rawDef)) continue;
    const definition = stripGrammarTag(rawDef), partOfSpeech = String(s.partOfSpeech || 'word').trim().toLowerCase(), key = `${partOfSpeech}|${definition.toLowerCase().replace(/\s+/g, ' ')}`;
    const candidate = { id: s.id || `sense-${cleaned.length}`, partOfSpeech, definition, sourceDefinition: definition, labels: collectLabels(s), ...(Array.isArray(s.sourceDefinitions) ? { sourceDefinitions: s.sourceDefinitions } : {}), ...(Array.isArray(s.groupedSenses) ? { groupedSenses: s.groupedSenses } : {}), usageNote: String(s.usageNote || '').trim(), sourceUrl: s.sourceUrl || '', attribution: s.attribution || '', example: String(s.example || '').trim(), synonyms: [...new Set((s.synonyms || []).filter(Boolean))].slice(0, 6), antonyms: [...new Set((s.antonyms || []).filter(Boolean))].slice(0, 6) };
    if (seen.has(key)) { const i = seen.get(key); if (sensePenalty(candidate) < sensePenalty(cleaned[i])) cleaned[i] = { ...candidate, id: cleaned[i].id }; }
    else { seen.set(key, cleaned.length); cleaned.push(candidate); }
  }
  if (!cleaned.length) throw new DictionaryApiError(`No usable definition was returned for “${word}”.`, 'BAD_RESPONSE');
  const current = cleaned.filter(s => sensePenalty(s) < 80), ranked = (current.length ? current : cleaned).sort((a, b) => sensePenalty(a) - sensePenalty(b));
  return groupSimilarSenses(sanitizeExistingExamples(word, ranked).map(s => ({ ...s, example: isModernUsageExample(word, s.example) ? s.example : '', needsExample: !isModernUsageExample(word, s.example) })), { word }).slice(0, 30);
}

const finishResult = (word, phonetic, audioUrl, senses, source, rawSenses = senses) => ({
  word, phonetic: phonetic || '', audioUrl: audioUrl || '', senses, ...senses[0], imageUrl: '', source,
  rawDictionarySenses: rawSenses.filter(s => typeof s.definition === 'string' && s.definition.trim() && !isGroupingHeader(s.definition)).map((s, i) => ({ ...s, id: `dictionary-raw-${i}`, sourceDefinition: s.definition, labels: collectLabels(s) }))
});
const cachedResult = (data, cleanWord) => { const senses = distinctSenses(Array.isArray(data.senses) ? data.senses : [data], data.word || cleanWord); return { ...data, senses, ...senses[0], source: 'cache' }; };

function flattenFreeApiSense(entry, sense, inh = {}) {
  const ex = [...(sense?.examples || []), ...(sense?.quotes || []).map(q => q?.text || '')];
  const cur = { partOfSpeech: entry.partOfSpeech, definition: sense?.definition, sourceUrl: inh.sourceUrl, attribution: inh.attribution, example: ex.find(v => isModernUsageExample({ word: entry.lookupWord, partOfSpeech: entry.partOfSpeech }, v)) || '', tags: [...sourceLabels(inh.tags), ...sourceLabels(sense?.tags)], labels: [...sourceLabels(inh.labels), ...sourceLabels(sense?.labels)], categories: [...sourceLabels(inh.categories), ...sourceLabels(sense?.categories)], synonyms: [...(inh.synonyms || []), ...(sense?.synonyms || [])], antonyms: [...(inh.antonyms || []), ...(sense?.antonyms || [])] };
  return [cur, ...(sense?.subsenses || []).flatMap(sub => flattenFreeApiSense(entry, sub, cur))];
}

function parseFreeDictionary(payload, cleanWord) {
  if (Array.isArray(payload)) {
    const entries = payload.filter(e => e && Array.isArray(e.meanings));
    if (!entries.length) return null;
    const ph = entries.flatMap(e => Array.isArray(e.phonetics) ? e.phonetics : []), rawAudio = ph.find(i => i?.audio)?.audio || '';
    const phonetic = entries.find(e => e.phonetic)?.phonetic || ph.find(i => i?.text)?.text || '', word = String(entries[0].word || cleanWord).toLowerCase();
    const senses = entries.flatMap(e => e.meanings.flatMap(m => (m?.definitions || []).map(d => ({ partOfSpeech: m.partOfSpeech, definition: d?.definition, example: d?.example, tags: [...sourceLabels(m.tags), ...sourceLabels(d?.tags)], labels: [...sourceLabels(m.labels), ...sourceLabels(d?.labels)], synonyms: [...(m.synonyms || []), ...(d?.synonyms || [])], antonyms: [...(m.antonyms || []), ...(d?.antonyms || [])] }))));
    return finishResult(word, phonetic, rawAudio.startsWith('//') ? `https:${rawAudio}` : rawAudio, distinctSenses(senses, word), 'dictionary', senses);
  }
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  if (!entries.length) return null;
  const word = String(payload.word || cleanWord).toLowerCase(), phonetic = entries.flatMap(e => e.pronunciations || []).find(i => i?.text)?.text || '';
  const senses = entries.flatMap(e => (e.senses || []).flatMap(s => flattenFreeApiSense({ ...e, lookupWord: payload.word || cleanWord }, s, { ...e, sourceUrl: payload.source?.url || '', attribution: payload.source?.license?.name || '' })));
  return finishResult(word, phonetic, '', distinctSenses(senses, word), 'freedictionaryapi.com', senses);
}

function parseDatamuse(payload, cleanWord) {
  const exact = (Array.isArray(payload) ? payload : []).find(i => String(i?.word || '').toLowerCase() === cleanWord && Array.isArray(i.defs) && i.defs.length);
  if (!exact) return null;
  const senses = exact.defs.map(def => { const [p, ...rest] = String(def).split('\t'); return { partOfSpeech: PART_MAP[p] || p || 'word', definition: rest.join(' ').trim() }; });
  return finishResult(cleanWord, '', '', distinctSenses(senses, cleanWord), 'datamuse', senses);
}

async function requestJson(url, fetchImpl, timeoutMs, signal) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal });
    if (res.status === 404) throw new DictionaryApiError('Not found.', 'NOT_FOUND');
    if (!res.ok) throw new DictionaryApiError(`Dictionary service returned HTTP ${res.status}.`, 'HTTP');
    return await res.json();
  } finally { clearTimeout(timer); }
}

export async function fetchWordDetails(word, options = {}) {
  options.signal?.throwIfAborted();
  const cleanWord = normalizeQuery(word), fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis), timeoutMs = options.timeoutMs || 3200;
  const storage = options.entryCacheStorage ?? (options.storage === undefined ? globalThis.localStorage : options.storage), cache = readObjectCache(storage, CACHE_KEY);
  if (!options.force && cacheEntryIsFresh(cache[cleanWord], options.cacheTtlMs || 7 * DAY_MS)) return cachedResult(cache[cleanWord].data, cleanWord);
  if (!fetchImpl) { if (cache[cleanWord]?.data) return cachedResult(cache[cleanWord].data, cleanWord); throw new DictionaryApiError('Dictionary lookup is unavailable in this browser.', 'NETWORK'); }
  const notFound = cause => new DictionaryApiError(`“${cleanWord}” was not found in the dictionary.`, 'NOT_FOUND', cause);
  let primaryError, fallbackError, result;
  try {
    result = parseFreeDictionary(await requestJson(`${PRIMARY_API}${encodeURIComponent(cleanWord)}`, fetchImpl, Math.min(timeoutMs, 2200), options.signal), cleanWord);
    if (!result) throw notFound();
  } catch (error) {
    options.signal?.throwIfAborted(); primaryError = error;
    try { result = parseDatamuse(await requestJson(`${FALLBACK_API}?sp=${encodeURIComponent(cleanWord)}&md=d&max=3`, fetchImpl, Math.min(timeoutMs, 1600), options.signal), cleanWord); if (!result) throw notFound(); }
    catch (fb) { fallbackError = fb; }
  }
  options.signal?.throwIfAborted();
  if (!result) {
    if (cache[cleanWord]?.data) return cachedResult(cache[cleanWord].data, cleanWord);
    if (fallbackError instanceof DictionaryApiError && fallbackError.code === 'NOT_FOUND') throw notFound(primaryError);
    throw new DictionaryApiError('Could not reach a dictionary service. Check your connection and try again.', 'NETWORK', fallbackError || primaryError);
  }
  if (result.word !== cleanWord) result = { ...result, correctedFrom: cleanWord };
  cache[cleanWord] = { cachedAt: Date.now(), data: result };
  if (result.word !== cleanWord) cache[result.word] = { cachedAt: Date.now(), data: result };
  writeRecentObjectCache(storage, CACHE_KEY, cache, 250);
  return result;
}
