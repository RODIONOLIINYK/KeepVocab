export const DEFAULT_TRANSLATION_LANGUAGE = 'en';
export const normalizeTranslationLanguage = value => (value === 'uk' ? 'uk' : DEFAULT_TRANSLATION_LANGUAGE);
export function getTranslationLanguage(storage = globalThis.localStorage) {
  try { return normalizeTranslationLanguage(JSON.parse(storage?.getItem('keepvocab_settings') || '{}')?.translationLanguage); }
  catch { return DEFAULT_TRANSLATION_LANGUAGE; }
}
export const isUkrainianTranslationEnabled = storage => getTranslationLanguage(storage) === 'uk';
export const getTranslationName = storage => (isUkrainianTranslationEnabled(storage) ? 'Ukrainian' : 'English');
