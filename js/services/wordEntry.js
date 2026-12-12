import { imageCandidateBudget } from './imagePolicy.js';
import { createImageScoringSession } from './imagePixels.js';
import { fetchEnglishEntry, enrichEnglishEntry } from './englishEnrichment.js?v=18908';
import { withEntryTranslations } from './dictionaryApi.js?v=18908';
import { bulkResultToWord, attachImagesSequentially, withSkippableImages } from './bulkWords.js?v=18908';
import { sanitizeExistingExamples } from './exampleSearch.js?v=18908';
import { findRelevantImages, imageUrlsForWords, prepareImageScenes } from './imageSearch.js?v=18908';
import { withLearnerExplanations, allEntrySenses } from './learningDefinitions.js?v=18908';
import { groupEntrySensesLocally, consolidateEntrySenses } from './localSenseGrouping.js?v=18908';

export const fetchWordEntry = async (word, _c = 'english', options = {}) =>
  withLearnerExplanations(await consolidateEntrySenses(await fetchEnglishEntry(word, options), options), { ...options, learnerExplanations: false });
export const fetchAiWordEntry = async (word, _c = 'english', options = {}) =>
  withLearnerExplanations(await groupEntrySensesLocally(await enrichEnglishEntry(word, { ...options, force: true }), options), { ...options, learnerExplanations: false });

export async function prepareBulkLearnerExplanations(results, options = {}) {
  const selected = results.flatMap((r, index) => {
    if (r.status !== 'ready' || r.meaningMode === 'raw') return [];
    const senses = allEntrySenses(r.data), senseIndex = Math.max(0, Math.min(Math.floor(Number(r.selectedSenseIndex)) || 0, senses.length - 1));
    return senses[senseIndex]?.meaningGroup ? [] : [{ index, senseIndex, sense: { ...senses[senseIndex], word: r.data.word || r.term } }];
  });
  if (!selected.length) return results;
  const explained = await withLearnerExplanations({ senses: selected.map(i => i.sense) }, { explanationBatchSize: 20, ...options, learnerExplanations: options.learnerExplanations === true });
  const byIndex = new Map(selected.map((item, i) => [item.index, { ...item, sense: explained.senses[i] }]));
  return results.map((r, index) => {
    const rep = byIndex.get(index);
    if (!rep) return r;
    const updated = allEntrySenses(r.data), count = r.data.senses?.length || 1;
    updated[rep.senseIndex] = rep.sense;
    return { ...r, data: { ...r.data, senses: updated.slice(0, count), additionalSenses: updated.slice(count), ...updated[0] } };
  });
}

export function wordEntryToWord(entry, senseIndex = 0) {
  const sense = allEntrySenses(entry)[senseIndex];
  if (!sense) throw new Error(`No meaning found for “${entry.word}”.`);
  return { ...bulkResultToWord({ term: entry.word, status: 'ready', data: entry }, senseIndex), courseId: 'english', sourceUrl: sense.sourceUrl || entry.sourceUrl, attribution: sense.attribution || entry.attribution };
}

export async function prepareWordsForLibrary(words, { existingWords = [], onProgress, findImages = findRelevantImages, ...translationOptions } = {}) {
  const checked = words.map(word => {
    if (!word?.word || !String(word.definition || '').trim()) throw new Error('Choose a meaning before saving.');
    return sanitizeExistingExamples(word.word, [{ ...word, courseId: 'english' }])[0];
  });
  const explained = await withLearnerExplanations({ senses: checked }, { ...translationOptions, learnerExplanations: false });
  const imageOptions = { ...translationOptions, imageCandidateBudget: imageCandidateBudget(translationOptions), deferImageScoring: Boolean(translationOptions.imageScoringSession) };
  const withOther = w => ({ ...w, otherDefinitions: [...new Set([...(w.otherDefinitions || []), ...existingWords.filter(i => String(i.word || '').toLowerCase() === w.word.toLowerCase()).map(i => i.sourceDefinition || i.definition)].filter(d => d && d !== (w.sourceDefinition || w.definition)))] });
  const scenesPromise = imageOptions.imageCandidateBudget === 3 || imageOptions.skipImagesSignal?.aborted ? Promise.resolve(null) : prepareImageScenes(explained.senses.map(withOther), imageOptions).catch(() => null);
  const translated = await withEntryTranslations(explained, translationOptions), session = imageOptions.imageScoringSession || createImageScoringSession();
  try {
    return await withSkippableImages(translated.senses, async () => {
      const prepared = await scenesPromise;
      const visualWords = translated.senses.map((w, i) => { const item = withOther(w); if (prepared?.[i]?.imageScenes) item.imageScenes = prepared[i].imageScenes; else delete item.imageScenes; return item; });
      return imageOptions.skipImagesSignal?.aborted ? translated.senses : attachImagesSequentially(visualWords, findImages, { ...imageOptions, imageScoringSession: session, aiScenes: false, excludeUrls: imageUrlsForWords(existingWords), onProgress });
    }, imageOptions.skipImagesSignal);
  } finally { if (!imageOptions.imageScoringSession) session.clear(); }
}
