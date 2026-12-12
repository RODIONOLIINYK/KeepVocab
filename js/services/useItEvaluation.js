import { generateGeminiContent, resolveGeminiSettings } from './geminiSettings.js?v=18908';
import { sentenceUsesTargetForm, targetWordForms } from '../utils/wordForms.js?v=18908';
import { getTranslationName, isUkrainianTranslationEnabled } from './translationSettings.js?v=18908';
import { readObjectCache, writeRecentObjectCache } from '../utils/storageCache.js?v=18908';

const USE_IT_CACHE_KEY = 'keepvocab_use_it_eval_cache_v1';
const WORD_CHECK_FEEDBACK = /(?:include|insert|use|write|contain).{0,35}(?:target|headword|word|\b[a-z][a-z'-]*\b).{0,25}(?:sentence|exact|form)|(?:missing|does not contain).{0,25}(?:target|headword|word)/i;

const safeFeedback = (result, correct) => {
  const fb = String(result?.feedback || '').trim();
  return !fb || WORD_CHECK_FEEDBACK.test(fb) ? (correct ? 'The sentence clearly communicates the saved meaning.' : 'Rewrite the sentence so it clearly expresses the saved meaning and sounds natural.') : fb;
};

export function evaluateUseItFallback(word, sentence) {
  const has = Boolean(String(sentence || '').trim());
  return {
    used: sentenceUsesTargetForm(sentence, word), senseCorrect: null, grammatical: null, natural: null, correct: has,
    feedback: has ? 'Your sentence is saved. Connect Gemini for meaning, grammar, and naturalness feedback.' : 'Write a sentence before checking.',
    improvedSentence: '', evaluatedBy: 'local-save'
  };
}

export async function evaluateUseItSentence(word, sentence, options = {}) {
  const fallback = evaluateUseItFallback(word, sentence), settings = resolveGeminiSettings(options);
  if (!fallback.correct || !settings.enabled) return fallback;
  const storage = options.storage === undefined ? globalThis.localStorage : options.storage;
  const cacheKey = JSON.stringify([settings.textModel, getTranslationName(storage), String(word.word || '').trim().toLowerCase(),
    String(word.partOfSpeech || '').trim().toLowerCase(), String(word.definition || '').trim(), String(sentence || '').trim().replace(/\s+/g, ' ')]);
  const cached = !options.force && readObjectCache(storage, USE_IT_CACHE_KEY)[cacheKey]?.data;
  if (cached && typeof cached === 'object') return { ...cached, used: fallback.used || cached.used || cached.correct };
  try {
    const uk = isUkrainianTranslationEnabled(options.storage) && word.translationLanguage === 'uk' && word.translation ? ` | Ukrainian: ${word.translation}` : '';
    const result = await generateGeminiContent(`You are a concise, encouraging English teacher evaluating whether a learner used a vocabulary meaning naturally.
Headword: ${word.word} | Saved meaning: ${word.definition}${uk} | POS: ${word.partOfSpeech || 'not specified'} | Example: ${word.example || 'none'}
Related spellings: ${targetWordForms(word).join(', ')} | Learner sentence: ${sentence}
Preferred meaning-hint language: ${getTranslationName(options.storage)}. Keep feedback and improvedSentence in English.
Judge meaning, grammar, and naturalness without exact-word matching. Accept number, possessive, third-person, past-tense, participle, gerund, comparative, superlative, or part-of-speech changes expressing the saved meaning; never require the exact headword spelling. Mark senseCorrect false for another meaning. Never ask the learner to insert the exact headword.
Return JSON only: used, senseCorrect, grammatical, natural, correct (booleans), feedback (one short sentence), improvedSentence (empty if none needed).`, { ...options, json: true, maxOutputTokens: 320 });
    const senseCorrect = Boolean(result.senseCorrect), grammatical = Boolean(result.grammatical), natural = Boolean(result.natural);
    const correct = Boolean(result.correct) || (fallback.used && senseCorrect && grammatical);
    const evaluated = { used: fallback.used || Boolean(result.used) || correct, senseCorrect, grammatical, natural, correct, feedback: safeFeedback(result, correct), improvedSentence: String(result.improvedSentence || ''), evaluatedBy: 'gemini' };
    const cache = readObjectCache(storage, USE_IT_CACHE_KEY); cache[cacheKey] = { cachedAt: Date.now(), data: evaluated };
    writeRecentObjectCache(storage, USE_IT_CACHE_KEY, cache, 160);
    return evaluated;
  } catch { return fallback; }
}
