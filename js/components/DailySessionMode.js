import { definitionForLearning, exampleForLearning } from '../services/learningDefinitions.js?v=18908';
import { buildWordChoices, ensureDailyStudyPlan, getActivePracticeWords, getScheduledPracticeWords, recordModeWordSelections } from '../services/wordSelection.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { buildScheduledPracticeSession, buildWeakWordsSession, weaknessScore } from '../services/dailySession.js?v=18908';
import { evaluateChoiceAnswer, evaluateRecallAnswer, recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { recordSessionCompletion } from '../services/learningStats.js?v=18908';
import { getStreakSummary } from '../services/studyActivity.js';
import { preloadAudioUrl, speakWord } from '../services/speechService.js?v=18912';
import { escapeHtml } from '../utils/html.js';
import { replaceTargetWordForm, sentenceUsesTargetForm } from '../utils/wordForms.js?v=18908';
import { evaluateUseItSentence } from '../services/useItEvaluation.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { buildSentencePuzzle, evaluateSentenceAssembly, generateSentenceBuilderSet } from '../services/sentenceBuilder.js';
import { mountUseItExercise } from './UseItExercise.js?v=18918';
import { answerEncouragement, bindClicks, bindListeningControls, bindSentencePuzzleControls, comboShellClasses, emitPracticeOutcome, focusPracticeInput, formatMemoryBoost, practiceProgress, renderChoiceGrid, renderComboBadge, renderListeningBubble, renderPracticeBurst, renderPracticeFrame, renderPracticeHeader, renderPracticeMascot, renderPracticeProgress, renderSentenceBubble, renderSentencePuzzleStage, renderTranslationHint, showPracticeNotice, updateUseItShell } from './PracticeElements.js?v=18915';
import { navigateTo as go } from '../utils/navigation.js';

const CHOICE_TYPES = new Set(['image-recognition', 'definition-recognition', 'meaning-recognition']);
const cloze = w => { const ex = exampleForLearning(w); return ex && sentenceUsesTargetForm(ex, w) ? `${replaceTargetWordForm(ex, w)} · Type the saved base word.` : `Complete with the word meaning “${definitionForLearning(w)}”.`; };
const exerciseCopy = (type, w) => ({
  'image-recognition': ['Visual Match', 'Choose the word that matches this image.'],
  'meaning-recognition': ['Choose the meaning', `What does “${w.word}” mean?`],
  'definition-recognition': ['Choose Word', definitionForLearning(w)],
  'listening-recall': ['Listen & Spell', 'Listen closely, then type the word.'],
  'sentence-builder': ['Build Sentence', `Arrange the tiles to use “${w.word}”.`],
  'context-cloze': ['Context', cloze(w)],
  'use-it': ['Use It', `Use “${w.word}” in your own sentence.`]
}[type] || ['Write the word', definitionForLearning(w)]);

function refreshPlanAt(container, at, refresh) {
  const deadline = Date.parse(at || ''), screen = container.firstElementChild;
  if (!Number.isFinite(deadline)) return;
  const check = () => { if (!container.isConnected || container.firstElementChild !== screen) return; const rem = deadline - Date.now(); if (rem <= 0) refresh(); else setTimeout(check, Math.min(rem + 50, 60000)); };
  setTimeout(check, Math.max(50, Math.min(deadline - Date.now() + 50, 60000)));
}

function renderSessionStreakStrip(settings) {
  const s = getStreakSummary(settings), streak = s.currentStreak > 0 ? `${s.currentStreak}-day streak` : 'Streak ready';
  const goal = s.goalReachedToday ? `Daily goal reached (${s.reviewsToday}/${s.dailyGoal})` : `${s.reviewsToday}/${s.dailyGoal} today`;
  const milestone = s.streakSafeToday ? 'Streak safe today' : `${s.streakRemaining} left to ${s.currentStreak ? 'keep' : 'start'} your streak`;
  return `<div class="session-rhythm-bar" aria-label="Streak summary"><span><i class="fa-solid fa-fire" aria-hidden="true"></i> <strong>${escapeHtml(streak)}</strong></span><span><i class="fa-solid fa-bullseye" aria-hidden="true"></i> ${escapeHtml(goal)}</span><span><i class="fa-solid fa-shield-halved" aria-hidden="true"></i> ${s.bankedFreezes}/${s.maxFreezes} freezes</span><span class="session-rhythm-milestone">${escapeHtml(milestone)}</span></div>`;
}

function renderScheduledRestState(container, onNavigate, notebookLabel, result = null) {
  const settings = ensureDailyStudyPlan(driveSync), session = buildScheduledPracticeSession(getScheduledPracticeWords(driveSync), settings);
  const plan = session.dailyPlan, ready = session.exercises.length > 0, waiting = plan.waitingTodayCount > 0;
  const quick = !ready && !getStreakSummary(settings).streakSafeToday;
  const nextTime = plan.nextReadyAt ? new Date(plan.nextReadyAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const heading = ready ? (result ? 'Session complete' : 'Ready to continue') : waiting ? 'A little space helps memory' : plan.isPlanComplete ? 'Today’s plan complete' : 'No reviews due today';
  const copy = ready ? `${session.wordCount} word${session.wordCount === 1 ? ' is' : 's are'} ready in today’s plan.`
    : waiting ? `${plan.waitingTodayCount} word${plan.waitingTodayCount === 1 ? ' still needs' : 's still need'} practice today.${nextTime ? ` The next review opens at ${nextTime}.` : ' They return when their review is due.'} FSRS spaces learning steps so you can try recalling them again.`
      : plan.isPlanComplete ? `You finished today’s plan.${plan.reviseTomorrowCount ? ` ${plan.reviseTomorrowCount} word${plan.reviseTomorrowCount === 1 ? ' is' : 's are'} currently scheduled to revise tomorrow.` : ' Your next plan starts at 8:00 AM.'}`
        : 'Your saved words are resting until their scheduled reviews. Your next plan starts at 8:00 AM.';
  container.innerHTML = `<section class="full-view-stack" aria-labelledby="practice-complete-heading"><div class="spec-card practice-shell review-recall-shell"><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-${waiting ? 'clock' : 'dumbbell'}" aria-hidden="true"></i> Practice</div><span class="muted-label">${escapeHtml(notebookLabel)}</span></div><div class="useful-empty-state${result ? ' mode-complete practice-completion' : ''}"><img class="mascot-result" src="assets/${waiting ? 'keepvocab-sprig-thinking' : 'keepvocab-sprig-celebrate'}.webp" alt="Sprig"><h2 id="practice-complete-heading">${heading}</h2><p role="status">${result ? `${result.correct} of ${result.total} exercises were correct. ` : ''}${escapeHtml(copy)}</p>${result ? `<div class="review-score-orb"><strong>${result.correct}</strong><span>correct</span></div>${renderSessionStreakStrip(settings)}` : ''}<div class="inline-actions">${ready ? '<button class="btn-green-solid" id="daily-continue">Continue today’s plan</button>' : quick ? '<button class="btn-green-solid" id="daily-quick">Quick round</button>' : ''}<button class="${ready || quick ? 'status-pill offline' : 'btn-green-solid'}" id="daily-finish">Back to Today</button><button class="status-pill offline" id="daily-open-library">Open library</button>${result ? '<button class="status-pill offline" id="daily-stats">View progress</button>' : ''}</div></div></div></section>`;
  bindClicks(container, { '#daily-quick': () => go('quick', onNavigate), '#daily-continue': () => renderDailySessionMode(container, onNavigate), '#daily-finish': () => go('dashboard', onNavigate), '#daily-open-library': () => go('library', onNavigate), '#daily-stats': () => go('stats', onNavigate) });
  refreshPlanAt(container, plan.nextReadyAt || plan.nextEvaluationAt, () => renderScheduledRestState(container, onNavigate, notebookLabel, result));
}

let useItController = null;
export function teardownDailySessionMode() { useItController?.destroy(); useItController = null; }

export function renderDailySessionMode(container, onNavigate, options = {}) {
  teardownDailySessionMode();
  const isWeak = options.kind === 'weak', notebookLabel = driveSync.getActiveNotebook();
  const words = isWeak ? getActivePracticeWords(driveSync) : getScheduledPracticeWords(driveSync);
  const session = isWeak ? buildWeakWordsSession(words) : buildScheduledPracticeSession(words, ensureDailyStudyPlan(driveSync));
  if (!session.exercises.length) {
    if (!isWeak && words.length) return renderScheduledRestState(container, onNavigate, notebookLabel);
    return showPracticeNotice(container, { image: 'assets/keepvocab-sprout-mascot.webp', title: isWeak ? 'No weak words ready' : 'Build your first workout', detail: isWeak ? 'Unresolved mistakes return when their next review is due. Recently recalled words get time to rest.' : 'Add vocabulary to the selected Library month and KeepVocab will choose the right first exercises.', actions: [{ id: 'daily-empty-action', label: isWeak ? 'Back to Today' : 'Add a word', run: () => (isWeak ? go('dashboard', onNavigate) : document.getElementById('btn-header-quick-add')?.click()) }] });
  }

  const queue = [...session.exercises], selectedIds = new Set(queue.map(ex => ex.wordId));
  recordModeWordSelections(driveSync, words.filter(w => selectedIds.has(w.id)), { mode: isWeak ? 'weak' : 'practice' });
  const initialWeak = new Map(words.map(w => [w.id, weaknessScore(w)])), retried = new Set(), aiSentences = new Map(), startedAt = performance.now();
  let index = 0, score = 0, combo = 0, answered = false, correct = false, hintsUsed = 0, memoryBoost = '', learnerResponse = '', confusedWithWordId = '', useItResult = null, sentencePuzzle = null, sentencePuzzleKey = '', sentenceChosenIds = [], choiceKey = '', optionsList = [], questionStartedAt = performance.now();

  if (!isWeak && getGeminiSettings().enabled) {
    const sWords = [...new Set(queue.filter(x => x.exerciseType === 'sentence-builder').map(x => x.wordId))].map(id => words.find(w => w.id === id)).filter(Boolean);
    if (sWords.length) generateSentenceBuilderSet(sWords).then(gen => { for (const item of gen?.items || []) aiSentences.set(String(item.wordId), item); }).catch(() => {});
  }

  const currentWord = () => driveSync.getWords().find(w => w.id === queue[index]?.wordId);
  const resetState = () => { answered = correct = false; hintsUsed = 0; memoryBoost = learnerResponse = confusedWithWordId = sentencePuzzleKey = ''; useItResult = sentencePuzzle = null; sentenceChosenIds = []; questionStartedAt = performance.now(); };
  const queueRetry = ex => { if (ex && !ex.isRetry && !retried.has(ex.wordId)) { retried.add(ex.wordId); queue.push({ id: `${ex.wordId}-retry-${queue.length}`, wordId: ex.wordId, exerciseType: ex.exerciseType === 'sentence-builder' ? 'typed-recall' : ex.exerciseType, source: ex.source, isRetry: true }); } };

  function complete() {
    const improved = driveSync.getWords().filter(w => (initialWeak.get(w.id) || 0) > weaknessScore(w)).length;
    recordSessionCompletion(session, { kind: options.kind || 'daily', exercises: queue.length, correct: score, minutes: Math.max(1, Math.round((performance.now() - startedAt) / 60_000)), weakWordsImproved: improved });
    if (!isWeak) return renderScheduledRestState(container, onNavigate, notebookLabel, { correct: score, total: queue.length });
    container.innerHTML = `<section class="full-view-stack"><div class="spec-card daily-complete-card"><img src="assets/keepvocab-sprig-celebrate.webp" alt="Sprig celebrating"><span class="eyebrow">Practice complete</span><h1>Your weak words are getting stronger</h1><p>${score} of ${queue.length} exercises were correct. ${improved ? `${improved} weak word${improved === 1 ? '' : 's'} improved.` : 'Mistakes are already shaping your next workout.'}</p><div class="daily-complete-metrics"><div><strong>${score}</strong><span>correct</span></div><div><strong>${queue.length}</strong><span>exercises</span></div><div><strong>${improved}</strong><span>recovered</span></div></div>${renderSessionStreakStrip(driveSync.getSettings())}<div class="inline-actions"><button class="btn-green-solid" id="daily-finish">Back to Today</button><button class="status-pill offline" id="daily-stats">View progress</button></div></div></section>`;
    bindClicks(container, { '#daily-finish': () => go('dashboard', onNavigate), '#daily-stats': () => go('stats', onNavigate) });
  }

  async function submit(answer, selectedId = '') {
    if (answered) return;
    const exercise = queue[index], word = currentWord();
    if (!word) return;
    answered = true; learnerResponse = String(answer || '').trim(); confusedWithWordId = selectedId && selectedId !== word.id ? selectedId : '';
    const type = exercise.exerciseType;
    if (type === 'use-it') { useItResult = await evaluateUseItSentence(word, learnerResponse); correct = useItResult.correct; }
    else if (type === 'sentence-builder' && sentencePuzzle) {
      const byId = new Map(sentencePuzzle.tiles.map(t => [t.id, t]));
      correct = evaluateSentenceAssembly(sentencePuzzle.targetTokens, sentenceChosenIds.map(id => byId.get(id)?.text).filter(Boolean), { opening: sentencePuzzle.opening, acceptedSentences: sentencePuzzle.acceptedSentences }).correct;
    } else correct = CHOICE_TYPES.has(type) ? evaluateChoiceAnswer(word.id, selectedId) : evaluateRecallAnswer(word.word, learnerResponse);
    const recallType = type === 'use-it' ? 'productive' : (type === 'context-cloze' || type === 'sentence-builder') ? 'context' : type === 'listening-recall' ? 'listening-recall' : CHOICE_TYPES.has(type) ? 'recognition' : 'free-recall';
    const applied = recordExerciseResult({ wordId: word.id, exerciseType: `daily-${type}`, correct, responseTimeMs: performance.now() - questionStartedAt, hintsUsed, recallType, producedUnaided: correct && !hintsUsed && !CHOICE_TYPES.has(type), confusedWithWordId, learnerResponse: recallType === 'productive' ? learnerResponse : '' });
    if (correct) { score += 1; combo += 1; memoryBoost = formatMemoryBoost(applied?.transition); } else { combo = 0; memoryBoost = ''; queueRetry(exercise); }
    emitPracticeOutcome(correct, combo); render();
  }

  function render(focusInput = false) {
    teardownDailySessionMode();
    if (index >= queue.length) return complete();
    const exercise = queue[index], word = currentWord();
    if (!word) { index += 1; resetState(); return render(); }
    if (exercise.exerciseType === 'sentence-builder') {
      const key = `${exercise.id}:${word.id}`, ai = aiSentences.get(String(word.id));
      if (sentencePuzzleKey !== key) { sentencePuzzle = buildSentencePuzzle(word, words, { sentence: ai?.sentence || null, chunks: ai?.chunks || null, acceptedSentences: ai?.acceptedSentences || null, source: ai?.source || 'saved-example' }); sentencePuzzleKey = key; sentenceChosenIds = []; }
      if (!sentencePuzzle) exercise.exerciseType = 'typed-recall';
    }
    const type = exercise.exerciseType, choiceMode = CHOICE_TYPES.has(type), cKey = `${index}:${word.id}:${type}`;
    if (choiceMode && cKey !== choiceKey) { choiceKey = cKey; optionsList = buildWordChoices(word, words, 4, type === 'meaning-recognition' ? 'definition' : 'word'); }
    const sessionLabel = options.kind === 'weak' ? 'Weak Words' : 'Practice';
    const progress = practiceProgress({ current: index, total: queue.length, score, answered });

    if (type === 'use-it') {
      renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card use-it-shell weak-use-it-shell${comboShellClasses(combo)}"><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-pen-nib" aria-hidden="true"></i> Use It</div><span class="muted-label">${escapeHtml(notebookLabel)}</span></div><div class="practice-topline"><button class="status-pill offline practice-exit" id="daily-exit" aria-label="Today"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i><span class="practice-exit-label">Today</span></button><span>${sessionLabel} · ${index + 1} of ${queue.length}</span><strong>${escapeHtml(progress.status)}</strong></div>${renderPracticeProgress({ completed: progress.completed, total: queue.length, label: `${sessionLabel} progress` })}<div id="weak-useit-exercise-root"></div></div></section>`, { key: `daily:${index}:useit` });
      container.querySelector('#daily-exit').addEventListener('click', () => go('dashboard', onNavigate));
      const root = container.querySelector('#weak-useit-exercise-root');
      useItController = mountUseItExercise(root, {
        word, focusInput, getCombo: () => combo, nextLabel: index + 1 >= queue.length ? 'Finish' : 'Continue',
        onEvaluated(res, sentence) {
          learnerResponse = sentence; useItResult = res; correct = res.correct; answered = true;
          recordExerciseResult({ wordId: word.id, exerciseType: 'daily-use-it', correct, responseTimeMs: performance.now() - questionStartedAt, hintsUsed, recallType: 'productive', producedUnaided: true, learnerResponse });
          if (correct) { score += 1; combo += 1; } else { combo = 0; queueRetry(exercise); }
          updateUseItShell(root, { combo, completed: index + 1, total: queue.length, correct });
        },
        onNext() { index += 1; resetState(); render(true); }
      });
      return;
    }

    if (!isWeak) {
      const visual = type === 'image-recognition', sentenceMode = type === 'sentence-builder' && sentencePuzzle, listening = type === 'listening-recall', contextMode = type === 'context-cloze';
      if (listening) preloadAudioUrl(word.audioUrl);
      const recallType = sentenceMode || contextMode ? 'context' : listening ? 'listening-recall' : visual ? 'recognition' : 'free-recall';
      const detail = sentenceMode ? sentencePuzzle.sentence : (exampleForLearning(word) || definitionForLearning(word));
      const heading = sentenceMode ? (sentencePuzzle.opening ? 'Complete the sentence' : 'Build the sentence') : listening ? 'Type what you hear' : visual ? 'Which word matches?' : contextMode ? 'Fill in the blank' : 'Write the word';
      const bubbleHtml = sentenceMode ? renderSentenceBubble(word, sentencePuzzle)
        : listening ? renderListeningBubble({ listenId: 'daily-listen', slowId: 'daily-listen-slow', copyHtml: `<p class="duo-bubble-copy">${escapeHtml(definitionForLearning(word))}</p>` })
          : contextMode ? `<blockquote class="duo-bubble-quote">${escapeHtml(cloze(word))}</blockquote><span class="review-pos-hint">${escapeHtml(word.partOfSpeech || 'word')}</span>`
            : `<blockquote class="duo-bubble-quote">${escapeHtml(definitionForLearning(word))}</blockquote>${renderTranslationHint(word)}<span class="review-pos-hint">${escapeHtml(word.partOfSpeech || 'word')}</span>`;
      const feedbackHtml = `<aside class="practice-answer-tray ${correct ? 'correct' : 'incorrect'}"><div class="practice-feedback ${correct ? 'correct' : 'incorrect'}" role="status" aria-live="polite"><strong><i class="fa-solid ${correct ? 'fa-check' : 'fa-xmark'}" aria-hidden="true"></i> ${correct ? escapeHtml(answerEncouragement({ correct, recallType, hintsUsed })) : (sentenceMode ? 'Expected sentence' : 'Answer')}${sentenceMode ? '' : `: ${escapeHtml(word.word)}`}</strong><span>${escapeHtml(detail)}</span>${correct && memoryBoost ? `<em class="memory-boost-pill"><i class="fa-solid fa-seedling" aria-hidden="true"></i> ${escapeHtml(memoryBoost)}</em>` : ''}</div><div class="answer-actions"><button class="status-pill offline" id="practice-hear-answer" aria-label="${sentenceMode ? 'Hear sentence' : 'Hear answer'}"><i class="fa-solid fa-volume-high" aria-hidden="true"></i><span>${sentenceMode ? 'Hear sentence' : 'Hear answer'}</span></button><button class="btn-green-solid" id="daily-next" data-practice-continue>${index + 1 === queue.length ? 'See result' : 'Next word'}</button></div></aside>`;
      const body = sentenceMode ? renderSentencePuzzleStage({ puzzle: sentencePuzzle, chosenIds: sentenceChosenIds, answered, correct, prefix: 'daily-sentence', feedbackHtml })
        : `${visual ? renderChoiceGrid({ options: optionsList, targetId: word.id, selectedId: answered ? (confusedWithWordId || word.id) : null, attribute: 'data-daily-choice' }) : ''}${answered ? feedbackHtml : visual ? '' : '<form class="practice-answer-form" id="daily-form"><input id="daily-answer" lang="en" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" placeholder="Type the word" aria-label="Your answer"><button class="btn-green-solid" data-sound="none">Check</button></form>'}`;
      renderPracticeFrame(container, `<section class="full-view-stack" aria-labelledby="practice-heading"><div class="spec-card practice-shell review-recall-shell${comboShellClasses(combo)}"><div class="card-header-bar"><div class="card-tag" id="practice-heading"><i class="fa-solid fa-dumbbell" aria-hidden="true"></i> Practice</div><span class="muted-label">${escapeHtml(notebookLabel)}</span></div>${renderPracticeHeader({ exitId: 'daily-exit', current: index, total: queue.length, score, answered })}<div class="${visual ? 'visual-prompt' : sentenceMode ? 'practice-prompt sentence-prompt' : 'practice-prompt typed-review-prompt'}">${visual ? `<div class="duo-stage-heading"><h2>${escapeHtml(heading)}</h2>${renderComboBadge(combo)}</div><figure class="practice-image-prompt"><img src="${escapeHtml(word.imageUrl)}" alt="Visual clue"></figure>` : renderPracticeMascot({ heading, bubbleHtml, answered, correct, combo, retry: Boolean(exercise.isRetry), talking: listening })}${body}</div></div></section>`, { key: `daily:${index}:${type}`, result: answered ? (correct ? 'correct' : 'incorrect') : '', step: sentenceChosenIds.length });
    } else {
      const [title, prompt] = exerciseCopy(type, word), meaningLabels = type === 'meaning-recognition' ? new Map(optionsList.map(o => [o.id, o.definition])) : null, inputLabel = type === 'use-it' ? 'Your sentence' : 'Your answer';
      const mascot = answered ? (correct ? 'assets/keepvocab-sprig-celebrate.webp' : 'assets/keepvocab-sprout-mascot.webp') : 'assets/keepvocab-sprig-thinking.webp';
      const weakBody = answered
        ? `<aside class="practice-answer-tray ${correct ? 'correct' : 'incorrect'}"><div class="answer-feedback-card ${correct ? 'correct' : 'incorrect'}" role="status" aria-live="polite"><i class="fa-solid ${correct ? 'fa-check' : 'fa-arrow-rotate-left'} answer-feedback-icon" aria-hidden="true"></i><div><strong>${escapeHtml(answerEncouragement({ correct, recallType: type === 'use-it' ? 'productive' : choiceMode ? 'recognition' : type === 'listening-recall' ? 'listening-recall' : 'free-recall', hintsUsed }))}</strong><span>${type === 'use-it' ? escapeHtml(useItResult?.feedback || '') : (correct ? escapeHtml(exampleForLearning(word) || definitionForLearning(word)) : `Answer: <b>${escapeHtml(word.word)}</b> — ${escapeHtml(definitionForLearning(word))}. It will be prioritized next time.`)}</span></div></div><button class="btn-green-solid" id="daily-next" data-practice-continue>Continue</button></aside>`
        : choiceMode ? `<div class="choice-grid">${optionsList.map(o => `<button class="choice-button" data-daily-choice="${escapeHtml(o.id)}"><span>${escapeHtml(meaningLabels ? meaningLabels.get(o.id) : o.word)}</span></button>`).join('')}</div>`
          : `<form class="practice-answer-form daily-answer-form ${exercise.exerciseType === 'use-it' ? 'is-sentence' : 'is-recall'}" id="daily-form">${exercise.exerciseType === 'use-it' ? `<input id="daily-answer" type="text" autocomplete="off" autocapitalize="sentences" spellcheck="true" placeholder="Write a natural sentence" aria-label="${inputLabel}">` : `<input id="daily-answer" lang="en" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" placeholder="Type your answer" aria-label="${inputLabel}">`}<button class="btn-green-solid" data-sound="none">Check</button></form><button class="daily-hint-button" id="daily-hint">Need a hint?</button><p class="daily-hint" id="daily-hint-copy" role="status" aria-live="polite"></p>`;
      renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card daily-session-shell${isWeak ? ' is-weak-session' : ''}${comboShellClasses(combo)}"><div class="daily-session-top"><button class="daily-exit-button" id="daily-exit" aria-label="Exit ${sessionLabel}"><i class="fa-solid fa-xmark" aria-hidden="true"></i><span class="daily-exit-label">Exit</span></button><div><span>${sessionLabel}</span><strong>${index + 1} of ${queue.length}</strong></div><span class="daily-score">${escapeHtml(progress.status)}</span></div>${renderPracticeProgress({ completed: progress.completed, total: queue.length, label: 'Practice progress' })}<div class="daily-exercise-stage ${answered ? (correct ? 'is-correct' : 'is-incorrect') : ''}"><div class="practice-sprig"><img class="daily-sprig" src="${mascot}" alt="" aria-hidden="true">${answered && correct ? renderPracticeBurst() : ''}</div><span class="eyebrow">${escapeHtml(title)}</span><h1>${escapeHtml(prompt)}</h1>${renderComboBadge(combo)}${type === 'image-recognition' && word.imageUrl ? `<figure class="daily-image-prompt"><img src="${escapeHtml(word.imageUrl)}" alt="Visual clue"></figure>` : ''}${type === 'listening-recall' ? '<button class="audio-btn-circle large" id="daily-listen" aria-label="Play the word"><i class="fa-solid fa-volume-high"></i></button>' : ''}${weakBody}</div></div></section>`, { key: `daily:${index}:${type}`, result: answered ? (correct ? 'correct' : 'incorrect') : '' });
    }

    container.querySelector('.practice-image-prompt img, .daily-image-prompt img')?.addEventListener('error', () => { if (queue[index] === exercise && !answered) { exercise.exerciseType = 'typed-recall'; render(); } });
    bindClicks(container, {
      '#daily-exit': () => go('dashboard', onNavigate),
      '#practice-hear-answer': () => (type === 'sentence-builder' && sentencePuzzle ? speakWord(sentencePuzzle.sentence, 'en-US', 0.95) : speakWord(word.word, 'en-US', 0.95, word.audioUrl)),
      '#daily-hint': () => { hintsUsed += 1; container.querySelector('#daily-hint-copy').textContent = type === 'use-it' ? `Try a situation where “${word.word}” naturally describes what happened.` : `It starts with “${word.word.slice(0, Math.min(2, word.word.length))}”.`; },
      '#daily-next': () => { index += 1; resetState(); render(true); }
    });
    if (type === 'listening-recall') bindListeningControls(container, { listenId: 'daily-listen', slowId: 'daily-listen-slow', onPlay: async (rate = 0.95) => { if (!(await speakWord(word.word, 'en-US', rate, word.audioUrl)) && queue[index] === exercise && !answered) { exercise.exerciseType = 'typed-recall'; render(); } } });
    bindSentencePuzzleControls(container, { prefix: 'daily-sentence', puzzle: sentencePuzzle, chosenIds: sentenceChosenIds, answered, onUpdate: next => { sentenceChosenIds = next; render(); }, onHint: () => { hintsUsed += 1; }, onCheck: () => void submit(sentenceChosenIds.join(' ')) });
    container.querySelectorAll('[data-daily-choice]').forEach(btn => btn.addEventListener('click', () => submit(btn.textContent, btn.dataset.dailyChoice)));
    container.querySelector('#daily-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const answer = container.querySelector('#daily-answer').value;
      if (!answer.trim()) return;
      if (type === 'use-it') { const btn = e.currentTarget.querySelector('button'); btn.disabled = true; btn.textContent = 'Checking…'; }
      await submit(answer);
    });
    if (type === 'listening-recall' && !answered && focusInput) void speakWord(word.word, 'en-US', 0.95, word.audioUrl);
    focusPracticeInput(container.querySelector('#daily-answer'), { allowTouch: focusInput });
  }
  render();
}
