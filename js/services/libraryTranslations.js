import { driveSync } from './driveSync.js?v=18908';
import { hasUkrainianTranslation, runBoundedTranslations, translateEnglishText } from './dictionaryApi.js?v=18908';
import { getTranslationLanguage, normalizeTranslationLanguage } from './translationSettings.js?v=18908';

const activeBackfills = new WeakMap();

export async function backfillLibraryTranslations(words, { persistence = driveSync, ...options } = {}) {
  const storage = options.storage === undefined ? persistence.storage : options.storage;
  const currentLang = () => typeof persistence.getSettings === 'function' ? normalizeTranslationLanguage(persistence.getSettings()?.translationLanguage) : getTranslationLanguage(storage);
  if (normalizeTranslationLanguage(options.translationLanguage ?? currentLang()) !== 'uk' || currentLang() !== 'uk') return 0;
  if (activeBackfills.has(persistence)) return activeBackfills.get(persistence);
  const isCurrent = () => !options.signal?.aborted && currentLang() === 'uk' && (!options.isCurrent || options.isCurrent());
  const translate = options.translate || translateEnglishText, seen = new Set();
  const maxWords = Math.max(0, Math.min(100, Math.floor(Number(options.maxWords ?? 20)) || 0));
  const concurrency = Math.max(1, Math.min(3, Math.floor(Number(options.concurrency ?? 2)) || 1));
  const queue = (Array.isArray(words) ? words : [])
    .filter(w => w?.id && !seen.has(w.id) && String(w.definition || '').trim() && !hasUkrainianTranslation(w.translation) && (w.courseId || 'english') === 'english' && seen.add(w.id))
    .slice(0, maxWords).map(({ id, word, definition, translation, translationLanguage }) => ({ id, word, definition, translation, translationLanguage }));
  const readCurrent = id => (persistence.getAllWords?.() || persistence.getWords?.() || []).find(w => w.id === id);
  const unchanged = (cur, orig) => cur && ['word', 'definition', 'translation', 'translationLanguage'].every(k => cur[k] === orig[k]);
  let updatedCount = 0;
  const pending = runBoundedTranslations(queue, {
    concurrency, shouldContinue: isCurrent, shouldSkip: orig => !unchanged(readCurrent(orig.id), orig),
    getText: orig => orig.definition, translate: def => translate(def, { ...options, storage }),
    onTranslated: (orig, translation) => {
      if (!isCurrent() || !unchanged(readCurrent(orig.id), orig)) return;
      try { persistence.updateWord(orig.id, { translation, translationLanguage: 'uk' }); updatedCount += 1; } catch {}
    }
  }).then(() => updatedCount).finally(() => { if (activeBackfills.get(persistence) === pending) activeBackfills.delete(persistence); });
  activeBackfills.set(persistence, pending);
  return pending;
}
