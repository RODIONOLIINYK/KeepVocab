import { dailyChallenge } from '../services/challenges.js';
import { definitionForLearning, exampleForLearning } from '../services/learningDefinitions.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { preloadAudioUrl, speakWord } from '../services/speechService.js?v=18912';
import { evaluateChoiceAnswer, evaluateRecallAnswer, recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { getStreakSummary } from '../services/studyActivity.js';
import { recordLearningExercise, recordSessionCompletion } from '../services/learningStats.js?v=18908';
import { buildQuickRound, selectPracticeWords } from '../services/dailySession.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, stableWordChoices } from '../services/wordSelection.js?v=18908';
import { bindClicks, bindListeningControls, comboShellClasses, emitPracticeOutcome, focusPracticeInput, renderAnswerFeedback, renderChoiceGrid, renderListeningBubble, renderPracticeFrame, renderPracticeHeader, renderPracticeMascot, renderTranslationHint, showPracticeNotice } from './PracticeElements.js?v=18915';
import { navigateTo as go } from '../utils/navigation.js';

const backAction = onNavigate => [{ id: 'mode-back-empty', label: 'Back to Today', run: () => go('dashboard', onNavigate) }];

export function renderSpellingMode(container, onNavigate) {
  const all = getActivePracticeWords(driveSync);
  const queue = selectPracticeWords(all, { mode: 'listen-and-spell', settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true });
  if (!queue.length) return showPracticeNotice(container, { icon: 'fa-keyboard', title: all.length ? 'All caught up' : 'Add vocabulary first', detail: all.length ? 'Your words are resting until their next review. Recent recall and mistakes determine when they return.' : 'Listen & Spell uses the words in your active month.', actions: backAction(onNavigate) });
  recordModeWordSelections(driveSync, queue, { mode: 'listen-and-spell' });
  let index = 0, score = 0, combo = 0, answered = false, correct = false, startedAt = performance.now();
  function render(focusInput = false) {
    if (index >= queue.length) return showPracticeNotice(container, { complete: true, title: 'Spelling session complete', detail: `You recalled ${score} of ${queue.length} words. Missed words will be prioritized in your next session.`, actions: [{ id: 'spell-again', label: 'Practice again', run: () => renderSpellingMode(container, onNavigate) }, { id: 'spell-dashboard', label: 'Back to Today', secondary: true, run: () => go('dashboard', onNavigate) }] });
    const word = queue[index];
    preloadAudioUrl(word.audioUrl);
    const bubbleHtml = renderListeningBubble({ listenId: 'spell-listen', slowId: 'spell-listen-slow', ariaLabel: 'Play word', copyHtml: `<blockquote class="duo-bubble-quote">${escapeHtml(definitionForLearning(word))}</blockquote>${renderTranslationHint(word)}` });
    const tray = answered
      ? `<aside class="practice-answer-tray ${correct ? 'correct' : 'incorrect'}"><div class="practice-feedback ${correct ? 'correct' : 'incorrect'}" role="status"><strong>${correct ? 'Correct' : `Answer: ${escapeHtml(word.word)}`}</strong><span>${correct ? 'Excellent recall.' : 'This word will return sooner for another review.'}</span></div><button class="btn-green-solid" id="spell-next" data-practice-continue>${index + 1 === queue.length ? 'See result' : 'Next word'}</button></aside>`
      : '<form class="practice-answer-form" id="spell-form"><input id="spell-answer" lang="en" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" placeholder="Type the word" aria-label="Spelling answer"><button class="btn-green-solid" data-sound="none">Check</button></form>';
    renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card practice-shell${comboShellClasses(combo)}">${renderPracticeHeader({ exitId: 'spell-exit', label: '', current: index, total: queue.length, score, answered })}<div class="practice-prompt">${renderPracticeMascot({ heading: 'Type what you hear', bubbleHtml, answered, correct, combo, talking: true })}<p class="speech-help" id="spell-audio-status" role="status" aria-live="polite"></p>${tray}</div></div></section>`, { key: `spell:${index}`, result: answered ? (correct ? 'correct' : 'incorrect') : '' });
    bindClicks(container, { '#spell-exit': () => go('dashboard', onNavigate), '#spell-next': () => { index += 1; answered = correct = false; startedAt = performance.now(); render(true); } });
    bindListeningControls(container, { listenId: 'spell-listen', slowId: 'spell-listen-slow', onPlay: async (rate, btn) => {
      if (btn) { btn.disabled = true; btn.classList.add('playing'); }
      const played = await speakWord(word.word, 'en-US', rate, word.audioUrl);
      if (btn) { btn.disabled = false; btn.classList.remove('playing'); }
      const status = !played && container.querySelector('#spell-audio-status');
      if (status) status.textContent = 'Speech is unavailable. Install or enable an English voice in this device’s speech settings.';
    } });
    container.querySelector('#spell-form')?.addEventListener('submit', e => {
      e.preventDefault();
      const answer = container.querySelector('#spell-answer').value.trim().toLowerCase();
      if (!answer) return;
      correct = evaluateRecallAnswer(word.word, answer);
      if (correct) { score += 1; combo += 1; } else combo = 0;
      recordExerciseResult({ wordId: word.id, exerciseType: 'listen-and-spell', correct, responseTimeMs: performance.now() - startedAt, hintsUsed: 0, recallType: 'listening-recall', producedUnaided: correct });
      emitPracticeOutcome(correct, combo); answered = true; render();
    });
    focusPracticeInput(container.querySelector('#spell-answer'), { allowTouch: focusInput });
  }
  render();
}

export function renderQuickRound(container, onNavigate) {
  const settings = driveSync.getSettings(), streak = getStreakSummary(settings);
  const all = getActivePracticeWords(driveSync);
  if (!streak.streakRemaining || !all.length) return go('dashboard', onNavigate);
  const round = buildQuickRound(all, settings, streak.streakRemaining);
  renderWordRound(container, onNavigate, all, round, true);
}

export function renderRecallChallenge(container, onNavigate) {
  const settings = driveSync.getSettings(), all = getActivePracticeWords(driveSync);
  const { remaining } = dailyChallenge(settings);
  if (!remaining || !all.length) return go('dashboard', onNavigate);
  const round = buildQuickRound(all, settings, remaining).map(item => ({ ...item, typed: true }));
  if (!round.length) return go('dashboard', onNavigate);
  renderWordRound(container, onNavigate, all, round, true, true);
}

export function renderChooseWordMode(container, onNavigate) {
  const all = getActivePracticeWords(driveSync);
  const queue = selectPracticeWords(all, { mode: 'choose-word', settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true, minWords: 2 });
  if (new Set(all.map(w => w.word.toLowerCase())).size < 2) return showPracticeNotice(container, { icon: 'fa-list-check', title: 'Add at least two words', detail: 'Choose Word needs another word to create meaningful choices.', actions: backAction(onNavigate) });
  if (!queue.length) return showPracticeNotice(container, { icon: 'fa-list-check', title: 'All caught up', detail: 'Your words are resting until their next review. Recently recalled meanings stay out of the next set.', actions: backAction(onNavigate) });
  renderWordRound(container, onNavigate, all, queue.map(word => ({ word, scheduled: true })), false);
}

function renderWordRound(container, onNavigate, all, round, quick, challenge = false) {
  const mode = quick ? 'quick' : 'choose-word', label = challenge ? 'Daily challenge' : quick ? 'Quick round' : 'Choose Word';
  const scheduled = round.filter(item => item.scheduled).map(item => item.word);
  if (scheduled.length) recordModeWordSelections(driveSync, scheduled, { mode });
  const sessionStart = Date.now(), choiceState = { targetId: null, options: [] };
  let index = 0, score = 0, combo = 0, startedAt = performance.now(), result = null;

  function finish() {
    if (challenge) {
      const { remaining, days, badge, next } = dailyChallenge(driveSync.getSettings());
      const again = { id: 'recall-again', label: 'Try again', run: () => renderRecallChallenge(container, onNavigate) };
      return showPracticeNotice(container, {
        complete: !remaining, title: remaining ? 'Keep practicing' : 'Daily challenge complete!',
        detail: remaining ? `You got ${score} of ${round.length} right. Recall ${remaining} more ${remaining === 1 ? 'word' : 'words'} without hints to finish.`
          : `${badge ? badge + ' earned! ' : ''}${days}/7 days complete this week · ${next}.`,
        actions: [...(remaining ? [again] : []), { id: 'recall-home', label: 'Back to Today', secondary: Boolean(remaining), run: () => go('dashboard', onNavigate) }]
      });
    }
    if (!quick) return showPracticeNotice(container, { complete: true, title: 'Choose Word complete', detail: `You matched ${score} of ${round.length} definitions. Missed meanings will come first next time.`, actions: [{ id: 'choose-again', label: 'Try again', run: () => renderChooseWordMode(container, onNavigate) }, { id: 'choose-dashboard', label: 'Back to Today', secondary: true, run: () => go('dashboard', onNavigate) }] });
    return go('dashboard', onNavigate);
  }

  function answer(value) {
    if (result !== null || !value.trim()) return;
    const { word, typed, scheduled } = round[index];
    const correct = typed ? evaluateRecallAnswer(word.word, value) : evaluateChoiceAnswer(word.id, value);
    result = { correct, value };
    if (correct) { score++; combo++; } else combo = 0;
    const evidence = { wordId: word.id, exerciseType: mode, correct, responseTimeMs: performance.now() - startedAt,
      recallType: typed ? 'free-recall' : 'recognition', producedUnaided: typed && correct, confusedWithWordId: typed || correct ? '' : value };
    if (scheduled) recordExerciseResult(evidence);
    else {
      driveSync.recordReview();
      recordLearningExercise(evidence);
    }
    if (quick && index + 1 === round.length) {
      recordSessionCompletion({ id: `quick-${sessionStart}` }, { kind: mode, exercises: round.length, correct: score, minutes: Math.max(1, Math.round((Date.now() - sessionStart) / 60000)) });
    }
    emitPracticeOutcome(correct, combo);
    render();
  }

  function render() {
    if (index >= round.length) return finish();
    const { word, typed } = round[index], answered = result !== null, correct = result?.correct;
    const bubbleHtml = `<blockquote class="duo-bubble-quote">${escapeHtml(definitionForLearning(word))}</blockquote>${renderTranslationHint(word)}`;
    const controls = typed
      ? answered ? '' : '<form class="practice-answer-form" id="quick-form"><input id="quick-answer" aria-label="Your answer" placeholder="Type the word" autocomplete="off" autocapitalize="none" spellcheck="false" required><button class="btn-green-solid" data-sound="none">Check</button></form>'
      : renderChoiceGrid({ options: stableWordChoices(choiceState, word, all), targetId: word.id, selectedId: result?.value ?? null });
    const feedback = renderAnswerFeedback({ answered, correct, answer: word.word, detail: exampleForLearning(word) || '',
      recallType: typed ? 'free-recall' : 'recognition', nextId: 'choose-next', nextLabel: index + 1 === round.length ? (quick && !challenge ? 'Back to Today' : 'See result') : 'Next question' });
    renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card practice-shell${comboShellClasses(combo)}">
      ${renderPracticeHeader({ exitId: 'choose-exit', label, current: index, total: round.length, score, answered })}
      <div class="practice-prompt choose-prompt">${renderPracticeMascot({ heading: typed ? 'Write the word' : 'Pick the matching word', bubbleHtml, answered, correct, combo })}
      ${controls}${feedback}</div></div></section>`, { key: `${mode}:${index}`, result: answered ? (correct ? 'correct' : 'incorrect') : '' });
    bindClicks(container, {
      '#choose-exit': () => go('dashboard', onNavigate),
      '#choose-next': () => { index++; result = null; startedAt = performance.now(); choiceState.targetId = null; render(); }
    });
    container.querySelectorAll('[data-choice]').forEach(btn => btn.addEventListener('click', () => answer(btn.dataset.choice)));
    const input = container.querySelector('#quick-answer');
    if (input) {
      input.form.addEventListener('submit', event => { event.preventDefault(); answer(input.value.trim()); });
      focusPracticeInput(input);
    }
  }
  render();
}
