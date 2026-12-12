import { driveSync } from '../services/driveSync.js?v=18908';
import { recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { speakWord } from '../services/speechService.js?v=18912';
import { buildLocalSentenceSet, buildSentencePuzzle, canBuildSentenceExercise, evaluateSentenceAssembly, generateSentenceBuilderSet } from '../services/sentenceBuilder.js';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, selectModeWords } from '../services/wordSelection.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { navigateTo as go } from '../utils/navigation.js';
import { bindClicks, bindSentencePuzzleControls, comboShellClasses, emitPracticeOutcome, formatMemoryBoost, renderPracticeFrame, renderPracticeHeader, renderPracticeMascot, renderSentenceBubble, renderSentencePuzzleStage, showPracticeNotice } from './PracticeElements.js?v=18915';

export function renderSentenceBuilderMode(container, onNavigate, options = {}) {
  const allWords = getActivePracticeWords(driveSync), geminiEnabled = getGeminiSettings().enabled, localWords = allWords.filter(canBuildSentenceExercise);
  const selectOpts = { mode: 'sentence-builder', limit: 10, settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true };
  const selectedWords = selectModeWords(geminiEnabled ? allWords : localWords, selectOpts), home = () => go('dashboard', onNavigate);
  if (!selectedWords.length) {
    return showPracticeNotice(container, !allWords.length
      ? { title: 'Save a word to start', detail: 'Add vocabulary and KeepVocab will turn your meanings into short phrase-tile sentence puzzles.', actions: [{ id: 'sentence-empty-primary', label: 'Add a word', run: () => document.getElementById('btn-header-quick-add')?.click() }, { id: 'sentence-empty-home', label: 'Back to Today', secondary: true, run: home }] }
      : { title: 'Connect Gemini or add examples', detail: 'Build Sentence generates short phrase puzzles with Gemini, or uses saved example sentences from your Library.', actions: [{ id: 'sentence-empty-gemini', label: 'Set up Google AI Studio', run: () => go('settings', onNavigate) }, { id: 'sentence-empty-library', label: 'Open library', secondary: true, run: () => go('library', onNavigate) }, { id: 'sentence-empty-home', label: 'Back to Today', secondary: true, run: home }] });
  }

  let words = [], itemByWordId = new Map(), index = 0, score = 0, combo = 0, answered = false, correct = false, hintsUsed = 0, memoryBoost = '', chosenIds = [], puzzle = null, startedAt = performance.now();

  const loadPuzzle = () => {
    const word = driveSync.getWords().find(x => x.id === words[index]?.id) || words[index], gen = word ? itemByWordId.get(String(word.id)) : null;
    puzzle = word ? buildSentencePuzzle(word, allWords, { sentence: gen?.sentence || null, chunks: gen?.chunks || null, acceptedSentences: gen?.acceptedSentences || null, source: gen?.source || 'saved-example' }) : null;
    chosenIds = []; answered = correct = false; hintsUsed = 0; memoryBoost = ''; startedAt = performance.now();
  };

  function startSession(generatedSet) {
    itemByWordId = new Map((generatedSet?.items || []).map(x => [String(x.wordId), x]));
    words = selectedWords.filter(w => itemByWordId.has(String(w.id)));
    if (!words.length) {
      const fallback = selectModeWords(localWords, selectOpts);
      if (!fallback.length) return showPracticeNotice(container, { title: 'Could not create sentence puzzles', detail: 'Check your Gemini connection or add example sentences in Library.', actions: [{ id: 'sentence-retry', label: 'Try again', run: () => load(true) }, { id: 'sentence-settings', label: 'Check AI settings', secondary: true, run: () => go('settings', onNavigate) }] });
      itemByWordId = new Map(buildLocalSentenceSet(fallback).items.map(x => [String(x.wordId), x]));
      words = fallback.filter(w => itemByWordId.has(String(w.id)));
    }
    recordModeWordSelections(driveSync, words, { mode: 'sentence-builder' });
    index = score = combo = 0; loadPuzzle(); render();
  }

  async function load(force = false) {
    if (!geminiEnabled) return startSession(buildLocalSentenceSet(selectedWords));
    showPracticeNotice(container, { loading: true, title: 'Creating fresh sentence puzzles…', detail: 'Generating short, unambiguous phrase puzzles from your saved meanings with Gemini.', actions: [{ id: 'sentence-cancel', label: 'Cancel', secondary: true, run: home }] });
    const loadingView = container.firstElementChild;
    try { const gen = await generateSentenceBuilderSet(selectedWords, { force }); if (container.contains(loadingView)) startSession(gen); }
    catch (err) {
      if (!container.contains(loadingView)) return;
      try { startSession(buildLocalSentenceSet(localWords.slice(0, 10))); }
      catch { showPracticeNotice(container, { title: 'Could not create sentence puzzles', detail: err?.message || 'Check your connection or Gemini API key and try again.', actions: [{ id: 'sentence-retry', label: 'Try again', run: () => load(true) }, { id: 'sentence-settings', label: 'Check AI settings', secondary: true, run: () => go('settings', onNavigate) }, { id: 'sentence-home', label: 'Back to Today', secondary: true, run: home }] }); }
    }
  }

  function render() {
    if (index >= words.length) return showPracticeNotice(container, { complete: true, title: 'Sentence Builder complete', detail: `You assembled ${score} of ${words.length} sentences cleanly. Putting phrases together locks vocabulary into active grammar.`, actions: [{ id: 'sentence-again', label: geminiEnabled ? 'Build fresh AI set' : 'Build another set', run: () => renderSentenceBuilderMode(container, onNavigate, { force: true }) }, { id: 'sentence-home', label: 'Back to Today', secondary: true, run: home }] });
    const word = driveSync.getWords().find(x => x.id === words[index].id) || words[index];
    if (!puzzle) { index += 1; loadPuzzle(); return render(); }

    const feedbackHtml = `<aside class="practice-answer-tray ${correct ? 'correct' : 'incorrect'}"><div class="practice-feedback ${correct ? 'correct' : 'incorrect'}" role="status" aria-live="polite"><strong><i class="fa-solid ${correct ? 'fa-check' : 'fa-xmark'}" aria-hidden="true"></i> ${correct ? 'Sentence locked in!' : 'Expected sentence'}</strong><span>${escapeHtml(puzzle.sentence)}</span>${correct && memoryBoost ? `<em class="memory-boost-pill"><i class="fa-solid fa-seedling" aria-hidden="true"></i> ${escapeHtml(memoryBoost)}</em>` : ''}</div><div class="inline-actions"><button type="button" class="status-pill offline" id="sentence-hear"><i class="fa-solid fa-volume-high" aria-hidden="true"></i> Hear sentence</button><button type="button" class="btn-green-solid" id="sentence-next" data-practice-continue>${index + 1 === words.length ? 'See result' : 'Next sentence'}</button></div></aside>`;
    renderPracticeFrame(container, `<section class="full-view-stack" aria-labelledby="sentence-heading"><div class="spec-card practice-shell sentence-shell${comboShellClasses(combo)}"><div class="card-header-bar"><div class="card-tag" id="sentence-heading"><i class="fa-solid fa-align-left" aria-hidden="true"></i> Build Sentence</div><span class="muted-label">${escapeHtml(driveSync.getActiveNotebook())}</span></div>${renderPracticeHeader({ exitId: 'sentence-exit', label: '', current: index, total: words.length, score, answered })}<div class="practice-prompt sentence-prompt">${renderPracticeMascot({ heading: puzzle.opening ? 'Complete the sentence' : 'Build the sentence', bubbleHtml: renderSentenceBubble(word, puzzle), answered, correct, combo })}${renderSentencePuzzleStage({ puzzle, chosenIds, answered, correct, prefix: 'sentence', feedbackHtml })}</div></div></section>`, { key: `sentence:${index}`, result: answered ? (correct ? 'correct' : 'incorrect') : '', step: chosenIds.length });

    bindClicks(container, { '#sentence-exit': home, '#sentence-hear': () => speakWord(puzzle.sentence, 'en-US', 0.92), '#sentence-next': () => { index += 1; loadPuzzle(); render(); } });
    bindSentencePuzzleControls(container, {
      prefix: 'sentence', puzzle, chosenIds, answered,
      onUpdate: next => { chosenIds = next; render(); },
      onHint: () => { hintsUsed += 1; },
      onCheck: () => {
        const byId = new Map(puzzle.tiles.map(t => [t.id, t]));
        answered = true;
        correct = evaluateSentenceAssembly(puzzle.targetTokens, chosenIds.map(id => byId.get(id)?.text).filter(Boolean), { opening: puzzle.opening, acceptedSentences: puzzle.acceptedSentences }).correct;
        if (correct) { score += 1; combo += 1; } else combo = 0;
        const applied = recordExerciseResult({ wordId: word.id, exerciseType: 'sentence-builder', correct, responseTimeMs: performance.now() - startedAt, hintsUsed, recallType: 'context', producedUnaided: correct && hintsUsed === 0 });
        memoryBoost = correct ? formatMemoryBoost(applied?.transition) : '';
        emitPracticeOutcome(correct, combo); render();
      }
    });
  }
  load(Boolean(options.force));
}
