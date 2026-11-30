import { renderPracticeFrame, renderPracticeProgress, comboShellClasses, renderComboBadge } from './PracticeElements.js?v=18915';
import { definitionForLearning, exampleForLearning } from '../services/learningDefinitions.js?v=18908';
import { isUkrainianTranslationEnabled } from '../services/translationSettings.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { speakWord } from '../services/speechService.js?v=18912';
import { recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { getRatingPreviews } from '../services/srsEngine.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { getActivePracticeWords, ensureDailyStudyPlan, recordModeWordSelections, selectModeWords } from '../services/wordSelection.js?v=18908';
import { navigateTo as go } from '../utils/navigation.js';
import { safeImageUrl } from '../utils/imageUrls.js';
import { dismissComboCelebration, showComboCelebration } from './ComboCelebration.js?v=18917';

export function renderFlashcardsMode(container, onNavigate) {
  const allWords = getActivePracticeWords(driveSync);
  const settings = ensureDailyStudyPlan(driveSync);
  const words = selectModeWords(allWords, { mode: 'flashcards', limit: 10, settings, useDailyPlan: true, allowCompletedPlanWords: true });
  if (!words.length) {
    container.innerHTML = `<section class="mode-empty-state"><img src="assets/keepvocab-sprig-thinking.webp" alt="Sprig thinking"><span class="eyebrow">Flashcards</span><h1>${allWords.length ? 'All caught up' : 'Your first card is waiting'}</h1><p>${allWords.length ? 'Your cards are resting until their next review. Recent answers shape when they return.' : 'Add a word and KeepVocab will preserve its exact meaning, example, and visual cue.'}</p><button class="btn-green-solid" id="flashcard-add">${allWords.length ? 'Back to Today' : 'Add vocabulary'}</button></section>`;
    container.querySelector('#flashcard-add').addEventListener('click', () => allWords.length ? go('dashboard', onNavigate) : document.getElementById('btn-header-quick-add')?.click());
    return;
  }
  recordModeWordSelections(driveSync, words, { mode: 'flashcards' });

  let currentIndex = 0;
  let combo = 0;
  let revealed = false;
  let completed = false;
  const ratedIds = new Set();
  let questionStartedAt = performance.now();
  let recallTimeMs = null;

  function move(delta) {
    currentIndex = Math.min(words.length - 1, Math.max(0, currentIndex + delta));
    revealed = false;
    questionStartedAt = performance.now();recallTimeMs = null;
    render();
    container.querySelector('#flashcard-reveal')?.focus({ preventScroll: true });
  }

  function toggleReveal() {
    if (recallTimeMs === null) recallTimeMs = performance.now() - questionStartedAt;
    revealed = !revealed;
    render();
    container.querySelector('#flashcard-reveal')?.focus({ preventScroll: true });
  }

  function render() {
    if (completed) {
      container.innerHTML = `<section class="mode-completion-card"><img src="assets/keepvocab-sprig-celebrate.webp" alt="Sprig celebrating"><span class="eyebrow">Flashcards complete</span><h1>${ratedIds.size} card${ratedIds.size === 1 ? '' : 's'} reviewed</h1><p>You made time for your words. Difficult meanings will return sooner, so each review keeps working for you.</p><div class="mode-completion-actions"><button class="btn-green-solid" id="flashcards-again">Review another set</button><button class="status-pill offline" id="flashcards-home">Today</button></div></section>`;
      container.querySelector('#flashcards-again').addEventListener('click', () => renderFlashcardsMode(container, onNavigate));
      container.querySelector('#flashcards-home').addEventListener('click', () => go('dashboard', onNavigate));
      return;
    }
    const word = driveSync.getWords().find(item => item.id === words[currentIndex].id) || words[currentIndex];

    const earlyStage = !word.mastery || Number(word.mastery.recall || 0) < .55;
    const imageUrl = safeImageUrl(word.imageUrl);
    const showImageOnPrompt = Boolean(imageUrl && earlyStage);
    const reviewResult = { exerciseType: 'flashcards', recallType: 'free-recall', producedUnaided: !showImageOnPrompt, hintsUsed: showImageOnPrompt ? 1 : 0 };
    const previews = getRatingPreviews(word, new Date(), { settings: driveSync.getSettings(), result: reviewResult });
    renderPracticeFrame(container, `<section class="flashcard-mode${comboShellClasses(combo)}" aria-labelledby="flashcard-word"><header class="exercise-topbar"><button class="status-pill offline practice-exit" id="flashcard-exit" aria-label="Exit flashcards"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i><span class="practice-exit-label">Exit</span></button><span class="exercise-progress">${currentIndex + 1} of ${words.length}</span><button class="audio-btn-circle" id="flashcard-speak" aria-label="Hear ${escapeHtml(word.word)}"><i class="fa-solid fa-volume-high"></i></button></header>
      ${renderPracticeProgress({ completed: ratedIds.size, total: words.length, label: 'Cards reviewed' })}
      ${renderComboBadge(combo)}
      <button class="smart-flashcard ${revealed ? 'revealed' : ''}" id="flashcard-reveal" aria-expanded="${revealed}">
        <div class="smart-flashcard-prompt" aria-hidden="${revealed}">${showImageOnPrompt ? `<img src="${escapeHtml(imageUrl)}" alt="Visual cue for ${escapeHtml(word.word)}">` : ''}<span class="eyebrow">${showImageOnPrompt ? 'Image-supported review' : 'Recall the meaning'}</span><h1 id="flashcard-word">${escapeHtml(word.word)}</h1><p>${escapeHtml(word.phonetic || '')}</p><small><i class="fa-solid fa-hand-pointer"></i> Tap or press Space to reveal</small></div>
        <div class="smart-flashcard-answer" aria-hidden="${!revealed}"><span class="eyebrow">${escapeHtml(word.partOfSpeech || 'word')}</span><h2>${escapeHtml(definitionForLearning(word))}</h2>${word.usageNote ? `<p class="meaning-usage"><strong>When to use it:</strong> ${escapeHtml(word.usageNote)}</p>` : ''}${isUkrainianTranslationEnabled() && word.translationLanguage === 'uk' && word.translation ? `<p class="word-translation" lang="uk">${escapeHtml(word.translation)}</p>` : ''}${exampleForLearning(word) ? `<blockquote>“${escapeHtml(exampleForLearning(word))}”</blockquote>` : '<p class="missing-example">Add a modern example in Library to see this meaning in use.</p>'}${imageUrl && !showImageOnPrompt ? `<img src="${escapeHtml(imageUrl)}" alt="Memory image for ${escapeHtml(word.word)}">` : ''}</div>
      </button>
      ${revealed ? `<div class="flashcard-rating" aria-label="How well did you remember?"><p>How well did you remember?</p><div>${['again','hard','good','easy'].map(rating => `<button class="flashcard-grade ${rating}" data-flashcard-rating="${rating}"><strong>${rating[0].toUpperCase() + rating.slice(1)}</strong><span>${escapeHtml(previews[rating].label)}</span></button>`).join('')}</div></div>` : '<p class="flashcard-guidance">Think of the exact meaning before revealing the card.</p>'}
      <div class="flashcard-nav"><button class="status-pill offline" id="flashcard-prev" ${currentIndex === 0 ? 'disabled' : ''}><i class="fa-solid fa-chevron-left"></i> Previous</button><button class="status-pill offline" id="flashcard-next" ${currentIndex === words.length - 1 ? 'disabled' : ''}>Next <i class="fa-solid fa-chevron-right"></i></button></div></section>`, { key: `cards:${currentIndex}`, step: revealed ? 'reveal' : 'conceal' });
    container.querySelector('#flashcard-exit').addEventListener('click', () => go('dashboard', onNavigate));
    container.querySelector('#flashcard-speak').addEventListener('click', () => speakWord(word.word, 'en-US', .9, word.audioUrl));
    container.querySelector('#flashcard-reveal').addEventListener('click', toggleReveal);
    container.querySelector('#flashcard-prev').addEventListener('click', () => move(-1));
    container.querySelector('#flashcard-next').addEventListener('click', () => move(1));
    container.querySelectorAll('[data-flashcard-rating]').forEach(button => button.addEventListener('click', () => {
      const rating = button.dataset.flashcardRating;
      const isCorrect = rating !== 'again';
      if (isCorrect) combo += 1;
      else {
        combo = 0;
        dismissComboCelebration();
      }
      recordExerciseResult({ wordId: word.id, exerciseType: 'flashcards', correct: isCorrect, ...reviewResult, responseTimeMs: recallTimeMs, learnerRating: rating });
      if (isCorrect) showComboCelebration(combo);
      ratedIds.add(word.id);
      window.dispatchEvent(new CustomEvent('keepvocab:progress'));
      if (currentIndex < words.length - 1) move(1); else { completed = true; render(); }
    }));
    const keyHandler = event => {
      if (!container.querySelector('.flashcard-mode')) return;
      if (event.target.matches('input,textarea,select')) return;
      if (event.code === 'Space' && !event.target.closest('button, a')) {
        event.preventDefault();
        toggleReveal();
      }
      if (event.key === 'ArrowLeft' && currentIndex > 0) move(-1);
      if (event.key === 'ArrowRight' && currentIndex < words.length - 1) move(1);
    };
    container.onkeydown = keyHandler;
  }
  render();
}
