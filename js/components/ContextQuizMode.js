import { driveSync } from '../services/driveSync.js?v=18908';
import { evaluateChoiceAnswer, recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { buildLocalContextSet, clozeContextSentence, generateContextExerciseSet } from '../services/contextExercises.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { DEFAULT_SESSION_SIZE } from '../services/dailySession.js?v=18908';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, selectModeWords, stableWordChoices } from '../services/wordSelection.js?v=18908';
import { comboShellClasses, emitPracticeOutcome, renderAnswerFeedback, renderChoiceGrid, renderPracticeFrame, renderPracticeHeader, renderPracticeMascot, showPracticeNotice } from './PracticeElements.js?v=18915';
import { navigateTo as go } from '../utils/navigation.js';

export const selectContextWords = (words, limit = DEFAULT_SESSION_SIZE, now = new Date(), settings = null) =>
  selectModeWords(words, { mode: 'context', limit, now, ...(settings ? { settings, useDailyPlan: true, allowCompletedPlanWords: true, minWords: 3 } : {}) });

export function renderContextQuizMode(container, onNavigate) {
  const allWords = getActivePracticeWords(driveSync), courseId = driveSync.getActiveCourseId();
  const contextWords = selectContextWords(allWords, DEFAULT_SESSION_SIZE, new Date(), ensureDailyStudyPlan(driveSync));
  const dashboard = () => go('dashboard', onNavigate), settings = () => go('settings', onNavigate);

  if (contextWords.length < 3) {
    const hasVocab = new Set(allWords.map(w => w.word.toLowerCase())).size >= 3;
    return showPracticeNotice(container, {
      title: hasVocab ? 'Fewer than 3 words ready' : 'Add 3 different words to this month',
      detail: hasVocab ? 'Context needs three words ready for review. Recently recalled words are resting; you can practice the remaining words in Practice.' : 'Context uses the month selected in Library. Add vocabulary or choose a month with at least three words.',
      actions: [...(hasVocab ? [{ id: 'context-practice', label: 'Practice ready words', run: () => go('review', onNavigate) }] : []), { id: 'context-library', label: 'Open library', run: () => go('library', onNavigate) }, { id: 'context-home', label: 'Back to Today', secondary: true, run: dashboard }]
    });
  }

  let contextSet = null, quizWords = [], current = 0, score = 0, combo = 0, selectedId = null, startedAt = 0;
  const choiceState = { targetId: null, options: [] };

  async function load(force = false) {
    if (!getGeminiSettings().enabled) return showPracticeNotice(container, { title: 'Connect Gemini to create Context sentences', detail: 'Create fresh sentences from the exact meanings saved in your selected month. Definitions stay hidden while you answer.', actions: [{ id: 'context-settings', label: 'Set up Google AI Studio', run: settings }, { id: 'context-home', label: 'Back to Today', secondary: true, run: dashboard }] });
    showPracticeNotice(container, { loading: true, title: 'Creating fresh context sentences…', detail: 'Each sentence is based on an exact meaning from your selected month.', actions: [{ id: 'context-cancel', label: 'Cancel', secondary: true, run: dashboard }] });
    const loadingView = container.firstElementChild;
    try { contextSet = await generateContextExerciseSet(contextWords, { force, courseId }); }
    catch (err) {
      if (!container.contains(loadingView)) return;
      try { contextSet = buildLocalContextSet(contextWords); }
      catch { return showPracticeNotice(container, { title: 'Could not create these sentences', detail: err?.message || 'Check your connection and try again.', actions: [{ id: 'context-retry', label: 'Try again', run: () => load(true) }, { id: 'context-settings', label: 'Check AI settings', secondary: true, run: settings }] }); }
    }
    if (!container.contains(loadingView)) return;
    quizWords = contextWords.filter(w => contextSet.items.some(item => item.wordId === String(w.id)));
    recordModeWordSelections(driveSync, quizWords, { mode: 'context' });
    startedAt = performance.now(); render();
  }

  function render() {
    if (current >= quizWords.length) return showPracticeNotice(container, { complete: true, title: 'Context complete', detail: `You completed ${score} of ${quizWords.length} sentences correctly. Missed words will be prioritized in your next session.`, actions: [{ id: 'context-again', label: 'Practice again', run: () => renderContextQuizMode(container, onNavigate) }, { id: 'context-home', label: 'Back to Today', secondary: true, run: dashboard }] });
    const target = quizWords[current], item = contextSet.items.find(x => x.wordId === String(target.id));
    const options = stableWordChoices(choiceState, target, allWords), answered = selectedId !== null, correct = evaluateChoiceAnswer(target.id, selectedId);
    const sourceLabel = item.source === 'saved-example' ? 'Saved example' : 'AI-generated sentence';
    renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card practice-shell${comboShellClasses(combo)}">${renderPracticeHeader({ exitId: 'context-exit', label: 'Context', current, total: quizWords.length, score, answered })}<div class="practice-prompt choose-prompt">${renderPracticeMascot({ heading: 'Fill in the blank', bubbleHtml: `<blockquote class="duo-bubble-quote" lang="en">${escapeHtml(clozeContextSentence(item.sentence, target.word))}</blockquote><span class="muted-label">${sourceLabel}</span>`, answered, correct, combo })}${renderChoiceGrid({ options, targetId: target.id, selectedId, attribute: 'data-context-word' })}${renderAnswerFeedback({ recallType: 'context', answered, correct, answer: target.word, detail: item.sentence, nextId: 'context-next', nextLabel: current + 1 === quizWords.length ? 'See results' : 'Next sentence' })}</div></div></section>`, { key: `context:${current}`, result: answered ? (correct ? 'correct' : 'incorrect') : '' });
    container.querySelector('#context-exit').addEventListener('click', dashboard);
    container.querySelectorAll('[data-context-word]').forEach(btn => btn.addEventListener('click', () => {
      if (selectedId !== null) return;
      selectedId = btn.dataset.contextWord;
      const isCorrect = evaluateChoiceAnswer(target.id, selectedId);
      if (isCorrect) { score += 1; combo += 1; } else combo = 0;
      recordExerciseResult({ wordId: target.id, exerciseType: 'context-cloze', correct: isCorrect, responseTimeMs: performance.now() - startedAt, recallType: 'context', producedUnaided: false, confusedWithWordId: isCorrect ? '' : selectedId });
      emitPracticeOutcome(isCorrect, combo); render();
      container.querySelector('#context-next')?.focus({ preventScroll: true });
    }));
    container.querySelector('#context-next')?.addEventListener('click', () => { current += 1; selectedId = null; startedAt = performance.now(); render(); container.querySelector('[data-context-word]')?.focus({ preventScroll: true }); });
  }
  load();
}
