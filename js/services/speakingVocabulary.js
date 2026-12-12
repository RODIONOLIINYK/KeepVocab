import { recordExerciseResult } from './exerciseResult.js';
import { sentenceUsesTargetForm } from '../utils/wordForms.js?v=18908';
import { selectModeWords } from './wordSelection.js?v=18908';
import { getSpeakingContextProfile } from './speakingPhrases.js?v=18908';

const STOP_WORDS = new Set('a an and are as at be been being by can could did do does for from had has have he her hers him his how i if in into is it its may me might my of on or our ours she should so than that the their theirs them they this those to too us was we were what when where which who why will with would you your yours'.split(' '));
const tokenStem = v => String(v || '').toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}-]+/gu, ' ').trim().split(/\s+/)
  .filter(t => t.length > 2 && !STOP_WORDS.has(t)).map(t => t.replace(/(?:ing|edly|ed|es|s)$/i, m => (t.length - m.length >= 4 ? '' : m)));

export function speakingContextRelevance(word, lesson) {
  if (!lesson) return 1;
  const ctx = getSpeakingContextProfile(lesson);
  const contextTokens = new Set(tokenStem([ctx.vocabularyTerms, lesson.title, lesson.goal, lesson.learnerRole, lesson.coachRole, ...(lesson.coachQuestions || []), lesson.scenarioTwist].join(' ')));
  const headOverlap = [...new Set(tokenStem(word?.word))].filter(t => contextTokens.has(t)).length;
  const meaningOverlap = [...new Set(tokenStem(`${word?.definition || ''} ${word?.example || ''}`))].filter(t => contextTokens.has(t)).length;
  const phrase = String(word?.word || '').toLowerCase();
  const exact = phrase.length > 3 && [lesson.title, lesson.goal, ...(lesson.coachQuestions || [])].some(v => String(v || '').toLowerCase().includes(phrase));
  return (!headOverlap && meaningOverlap < 2 && !exact) ? 0 : headOverlap * 3 + meaningOverlap + Number(exact) * 3;
}

export function speakingTargetScore(word, now = new Date()) {
  const m = word.mastery || {}, mistakes = word.mistakes || {}, noSpeak = Number(m.speaking || 0) === 0;
  const recent = Array.isArray(mistakes.recentFailures) ? mistakes.recentFailures.length : Number(mistakes.recentFailures || 0);
  const ageDays = Math.max(0, (now.getTime() - Date.parse(word.createdAt || now)) / 86_400_000);
  return (Date.parse(word.nextReviewDate || word.createdAt || 0) <= now.getTime() ? 30 : 0) + recent * 5 + Number(mistakes.consecutiveFailures || 0) * 7
    + Number(mistakes.incorrectAttempts || 0) + (noSpeak && Number(m.recall || 0) > 0 ? 24 : 0) + (noSpeak && Number(m.context || 0) > 0 ? 18 : 0) + (ageDays <= 14 ? 8 : 0) - (!word.word || !word.definition ? 100 : 0);
}

export function selectSpeakingTargets(words, { limit = 3, now = new Date(), lesson = null, settings = null } = {}) {
  return selectModeWords(lesson ? (words || []).filter(w => speakingContextRelevance(w, lesson) > 0) : words, {
    mode: 'speaking', limit, now, priorityShare: 0.5, rotateWithinFocus: true,
    ...(settings ? { settings, useDailyPlan: true, allowCompletedPlanWords: true } : {}),
    priorityScore: word => speakingContextRelevance(word, lesson) * 100 + speakingTargetScore(word, now)
  });
}

export function detectSpeakingActivations(targets, transcript) {
  const learnerText = (transcript || []).filter(e => e.role === 'learner').map(e => e.text).join(' ');
  return (targets || []).map(word => ({ word, used: sentenceUsesTargetForm(learnerText, word) }));
}

export function storeSpeakingActivations(targets, transcript, driveSync) {
  const activations = detectSpeakingActivations(targets, transcript);
  for (const { word, used } of activations) {
    if (!used) continue;
    recordExerciseResult({
      wordId: word.id, exerciseType: 'ai-speaking', correct: true, hintsUsed: false, recallType: 'speaking', producedUnaided: true,
      learnerResponse: (transcript || []).filter(e => e.role === 'learner' && sentenceUsesTargetForm(e.text, word)).map(e => e.text).join(' ')
    }, driveSync);
  }
  return activations;
}

export const buildVocabularySpeakingInstruction = targets => (!targets?.length ? '' : `\nVOCABULARY ACTIVATION: These words match this scenario: ${targets.map(w => `${w.word} (${w.definition})`).join('; ')}. Create only natural openings; relevance matters more than activating every word. Do not order the learner to use a specific word, do not say "now use the word", and do not say the target first. Continue naturally when used accurately; briefly recast if misused.`);

export function speakingSessionHighlights(transcript, activations) {
  const strongest = (transcript || []).filter(e => e.role === 'learner' && e.text?.trim()).sort((a, b) => b.text.length - a.text.length).slice(0, 2).map(e => e.text);
  return { used: (activations || []).filter(i => i.used).map(i => i.word), unused: (activations || []).filter(i => !i.used).map(i => i.word), strongest };
}
