import { imageSelectionPatch } from './imageSearch.js?v=18908';
import { IMAGE_REVIEW_BATCH_SIZE } from './imagePolicy.js';
import { hasUkrainianTranslation, TRANSLATION_LANGUAGE } from './dictionaryApi.js?v=18908';
import { entrySensesForMode } from './learningDefinitions.js?v=18908';

export const MAX_BULK_WORDS = 100, BULK_LOOKUP_DELAY_MS = 150;
const wait = ms => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());
const withoutImageCandidates = words => words.map(({ imageCandidates, ...word }) => word);
const isTransientLookupError = error => ['NETWORK', 'TIMEOUT', 'HTTP', 'RATE_LIMIT'].includes(String(error?.code || ''));

export function parseBulkWordList(value, limit = MAX_BULK_WORDS) {
  const seen = new Set();
  return String(value || '').split(/[\n,;]+/).map(i => i.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, '').trim())
    .filter(item => Boolean(item && !seen.has(item.toLocaleLowerCase()) && seen.add(item.toLocaleLowerCase()))).slice(0, Math.max(0, limit));
}

export async function lookupBulkWords(terms, lookup, options = {}) {
  const queue = [...terms].slice(0, MAX_BULK_WORDS), results = [], onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const delayMs = Math.max(0, Number(options.delayMs ?? 0)), retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 500)), retries = Math.max(0, Math.min(3, Number(options.retries ?? 0)));
  for (let index = 0; index < queue.length; index += 1) {
    options.signal?.throwIfAborted();
    const term = queue[index];
    let result;
    for (let attempt = 0; !result; ) {
      try { options.signal?.throwIfAborted(); result = { term, status: 'ready', data: await lookup(term) }; }
      catch (error) {
        options.signal?.throwIfAborted();
        if (attempt < retries && isTransientLookupError(error)) { await wait(retryDelayMs * ++attempt); continue; }
        result = { term, status: 'manual', error: error instanceof Error ? error.message : String(error) };
      }
    }
    options.signal?.throwIfAborted(); results.push(result);
    onProgress({ completed: index + 1, total: queue.length, term, status: result.status });
    if (index < queue.length - 1) await wait(delayMs);
  }
  return results;
}

export async function retryMissingBulkWords(results, lookup, options = {}) {
  const missing = (results || []).map((result, index) => ({ result, index })).filter(i => i.result?.status !== 'ready');
  if (!missing.length) return [...(results || [])];
  const retried = await lookupBulkWords(missing.map(i => i.result.term), lookup, options), merged = [...results];
  missing.forEach((item, i) => {
    const r = retried[i], ready = r.status === 'ready';
    merged[item.index] = { ...r, manualDefinition: ready ? '' : item.result.manualDefinition || '', manualTranslation: ready ? '' : item.result.manualTranslation || '' };
  });
  return merged;
}

export function dedupeBulkResults(results) {
  const seen = new Set();
  return (results || []).filter(r => { const k = String(r?.data?.word || r?.term || '').trim().toLocaleLowerCase(); return Boolean(k && !seen.has(k) && seen.add(k)); });
}

export async function withSkippableImages(words, prepareImages, signal) {
  if (!signal) return prepareImages();
  if (signal.aborted) return withoutImageCandidates(words);
  let skip;
  const skipped = new Promise(resolve => { skip = () => resolve(withoutImageCandidates(words)); signal.addEventListener('abort', skip, { once: true }); });
  try { return await Promise.race([Promise.resolve().then(() => (signal.aborted ? withoutImageCandidates(words) : prepareImages())), skipped]); }
  finally { signal.removeEventListener('abort', skip); }
}

export async function attachImagesSequentially(words, findImages, options = {}) {
  return withSkippableImages(words, async () => {
    const excluded = new Set((options.excludeUrls || []).filter(Boolean)), enriched = [], onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const signal = options.skipImagesSignal && options.signal ? AbortSignal.any([options.skipImagesSignal, options.signal]) : options.skipImagesSignal || options.signal;
    for (let index = 0; index < words.length; index += 1) {
      if (options.skipImagesSignal?.aborted || signal?.aborted) return withoutImageCandidates(words);
      const word = { ...words[index] };
      try {
        const found = await findImages(word, { aiScenes: false, ...options, signal, excludeUrls: [...excluded], limit: IMAGE_REVIEW_BATCH_SIZE });
        if (options.skipImagesSignal?.aborted) return withoutImageCandidates(words);
        const candidates = (Array.isArray(found) ? found : []).filter(img => img?.url && ![img.url, img.sourceUrl].some(u => u && excluded.has(u)));
        word.imageCandidates = candidates;
        const [image] = candidates;
        if (image?.url && image.ml?.screening !== 'pending' && !image.ml?.belowThreshold) { Object.assign(word, imageSelectionPatch(image)); excluded.add(image.url); if (image.sourceUrl) excluded.add(image.sourceUrl); }
      } catch { if (options.skipImagesSignal?.aborted) return withoutImageCandidates(words); }
      enriched.push(word);
      onProgress({ completed: index + 1, total: words.length, word: word.word, found: Boolean(word.imageUrl) });
    }
    return enriched;
  }, options.skipImagesSignal);
}

export function bulkResultToWord(result, senseIndex = 0, manualDefinition = '', manualTranslation = result?.manualTranslation || '') {
  const ready = result?.status === 'ready', data = ready ? result.data || {} : {}, senses = ready ? entrySensesForMode(data, result.meaningMode) : [];
  const sense = ready ? senses[Math.max(0, Math.min(Math.floor(Number(senseIndex)) || 0, senses.length - 1))] || {} : {};
  const word = (ready ? data.word : '') || result?.term || '', definition = ready ? sense.definition || '' : String(manualDefinition || '').trim();
  const rawTrans = ready ? sense.translation : manualTranslation, hasUk = hasUkrainianTranslation(rawTrans);
  const base = {
    word, lemma: sense.lemma || data.lemma || word, phonetic: sense.phonetic || data.phonetic || '', audioUrl: sense.audioUrl || data.audioUrl || '',
    partOfSpeech: sense.partOfSpeech || 'unknown', definition, translation: hasUk ? rawTrans.trim() : definition, translationLanguage: hasUk ? TRANSLATION_LANGUAGE : 'en',
    acceptedForms: sense.acceptedForms || data.acceptedForms || (word ? [word] : []), grammaticalTags: sense.grammaticalTags || data.grammaticalTags || [],
    example: ready ? sense.example || '' : String(result?.manualExample || '').trim(), explanationSource: ready ? sense.explanationSource || '' : 'manual'
  };
  return !ready ? base : { ...base, otherDefinitions: senses.filter(i => i !== sense).map(i => i.sourceDefinition || i.definition).filter(Boolean).slice(0, 8),
    sourceDefinition: sense.sourceDefinition || sense.definition || '', sourceDefinitions: sense.sourceDefinitions || [], groupedSenses: sense.groupedSenses || [],
    meaningGroup: sense.meaningGroup, sourceFingerprint: sense.sourceFingerprint || '', explanationModel: sense.explanationModel || '', explanationVersion: sense.explanationVersion || 0,
    usageNote: sense.usageNote || '', needsExample: Boolean(sense.needsExample), labels: sense.labels || [], exampleSourceUrl: sense.exampleSourceUrl || '', exampleAttribution: sense.exampleAttribution || '', exampleLicense: sense.exampleLicense || '' };
}
