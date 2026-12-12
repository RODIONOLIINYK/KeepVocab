import { driveSync } from '../services/driveSync.js?v=18908';
import { recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, selectModeWords } from '../services/wordSelection.js?v=18908';
import { mountUseItExercise } from './UseItExercise.js?v=18918';
import { comboShellClasses, renderPracticeFrame, renderPracticeHeader, showPracticeNotice, updateUseItShell } from './PracticeElements.js?v=18915';
import { createSpeechRecordingSession } from '../services/speechInput.js?v=18918';
import { navigateTo as go } from '../utils/navigation.js';

export { evaluateUseItFallback, evaluateUseItSentence } from '../services/useItEvaluation.js?v=18908';

let activeSpeechSession = null, exerciseController = null;
export function teardownUseItMode() { exerciseController?.destroy(); exerciseController = null; activeSpeechSession?.close(); activeSpeechSession = null; }

export function renderUseItMode(container, onNavigate) {
  teardownUseItMode();
  const allWords = getActivePracticeWords(driveSync);
  const words = selectModeWords(allWords, { mode: 'use-it', limit: 10, settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true });
  if (!words.length) return showPracticeNotice(container, { title: allWords.length ? 'All caught up' : 'Add vocabulary first', detail: allWords.length ? 'Your words are resting until their next review. Recall history keeps recently remembered words out of the next set.' : 'Use It turns saved meanings into active English.', actions: [{ id: 'useit-back', label: 'Back to Today', run: () => go('dashboard', onNavigate) }] });
  const speechSession = (activeSpeechSession = createSpeechRecordingSession());
  recordModeWordSelections(driveSync, words, { mode: 'use-it' });
  let index = 0, score = 0, combo = 0, startedAt = performance.now();

  function render(focusInput = false) {
    exerciseController?.destroy();
    const word = words[index];
    renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card use-it-shell${comboShellClasses(combo)}">${renderPracticeHeader({ exitId: 'useit-exit', label: 'Use It', current: index, total: words.length, score })}<div id="useit-exercise-root"></div></div></section>`, { key: `useit:${index}` });
    container.querySelector('#useit-exit').addEventListener('click', () => { teardownUseItMode(); go('dashboard', onNavigate); });
    const exerciseRoot = container.querySelector('#useit-exercise-root');
    exerciseController = mountUseItExercise(exerciseRoot, {
      word, focusInput, speechSession, getCombo: () => combo, nextLabel: index + 1 >= words.length ? 'Finish' : 'Next word',
      onEvaluated(result, sentence) {
        if (result.correct) { score += 1; combo += 1; } else combo = 0;
        recordExerciseResult({ wordId: word.id, exerciseType: 'use-it', correct: result.correct, responseTimeMs: performance.now() - startedAt, hintsUsed: 0, recallType: 'productive', producedUnaided: true, learnerResponse: sentence });
        updateUseItShell(exerciseRoot, { combo, completed: index + 1, total: words.length, correct: result.correct });
      },
      onNext() {
        if (index + 1 >= words.length) { exerciseController?.destroy(); teardownUseItMode(); go('dashboard', onNavigate); return; }
        index += 1; startedAt = performance.now(); render(true);
      }
    });
  }
  render();
}
