import { bindClicks, renderPracticeFrame, renderPracticeProgress, showPracticeNotice } from './PracticeElements.js?v=18915';
import { definitionForLearning } from '../services/learningDefinitions.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { playInteractionSound } from '../services/interactionSound.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, selectModeWords } from '../services/wordSelection.js?v=18908';
import { shuffleItems as shuffle } from '../utils/collections.js';
import { navigateTo as go } from '../utils/navigation.js';
import { updateAnimatedLayout } from '../utils/animatedLayout.js';

let activeSprintCleanup = null;
export function teardownMatchSprintMode() { activeSprintCleanup?.(); activeSprintCleanup = null; }
export const getUnmatchedWords = (items, matchedIds) => items.filter(word => !matchedIds.has(word.id));

export function renderMatchSprintMode(container, onNavigate) {
  teardownMatchSprintMode();
  const allWords = getActivePracticeWords(driveSync);
  const round = shuffle(selectModeWords(allWords, { mode: 'match-sprint', limit: 6, settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true, minWords: 2 }));
  if (round.length < 2) {
    const hasVocab = new Set(allWords.map(w => w.word.toLowerCase())).size >= 2;
    return showPracticeNotice(container, { icon: 'fa-stopwatch', title: hasVocab ? 'Fewer than 2 words ready' : 'Add two different words', detail: hasVocab ? 'Match Sprint needs two words ready for review. Recently recalled words are resting; Practice can use any remaining word.' : 'Match Sprint pairs exact meanings with spellings, so a round needs at least two different words in the active month.', actions: [{ id: 'match-back', label: 'Back to Today', run: () => go('dashboard', onNavigate) }] });
  }
  recordModeWordSelections(driveSync, round, { mode: 'match-sprint' });

  const terms = shuffle(round), definitions = shuffle(round), matched = new Set(), missed = new Set(), startedAt = performance.now();
  let selectedTerm = null, selectedDef = null, wrongPair = null, correctPair = null, resolving = false, animateBoard = true, mistakes = 0, disposed = false, feedbackTimer = null, attemptStartedAt = null, elapsedSeconds = 0;
  const timer = window.setInterval(() => { elapsedSeconds = Math.floor((performance.now() - startedAt) / 1000); const el = container.querySelector('#match-timer'); if (el) el.textContent = `${elapsedSeconds}s`; }, 250);
  activeSprintCleanup = () => { disposed = true; window.clearInterval(timer); window.clearTimeout(feedbackTimer); };
  const resetPair = () => { correctPair = wrongPair = selectedTerm = selectedDef = attemptStartedAt = null; resolving = false; };

  function complete() {
    window.clearInterval(timer);
    elapsedSeconds = Math.max(1, Math.floor((performance.now() - startedAt) / 1000));
    const confetti = Array.from({ length: 12 }, (_, i) => `<i style="--confetti-index:${i}" aria-hidden="true"></i>`).join('');
    container.innerHTML = `<section class="full-view-stack"><div class="spec-card useful-empty-state match-result"><div class="match-confetti" aria-hidden="true">${confetti}</div><i class="fa-solid fa-flag-checkered match-result-icon"></i><h2>Sprint complete</h2><p>You matched ${round.length} exact meanings in <strong>${elapsedSeconds} seconds</strong> with <strong>${mistakes} mistake${mistakes === 1 ? '' : 's'}</strong>.</p><div class="match-result-metrics"><div><strong>${elapsedSeconds}s</strong><span>Time</span></div><div><strong>${mistakes}</strong><span>Mistakes</span></div><div><strong>${round.length}</strong><span>Pairs</span></div></div><div class="inline-actions"><button class="btn-green-solid" id="match-again">New sprint</button><button class="status-pill offline" id="match-done">Back to Today</button></div></div></section>`;
    bindClicks(container, { '#match-again': () => renderMatchSprintMode(container, onNavigate), '#match-done': () => go('dashboard', onNavigate) });
  }

  function evaluate() {
    if (disposed || !selectedTerm || !selectedDef) return;
    const responseTimeMs = attemptStartedAt == null ? null : performance.now() - attemptStartedAt, isMatch = selectedTerm === selectedDef;
    resolving = true; playInteractionSound(isMatch ? 'correct' : 'wrong');
    if (isMatch) {
      const id = selectedTerm; correctPair = id; render();
      recordExerciseResult({ wordId: id, exerciseType: 'match-sprint', correct: true, responseTimeMs, hintsUsed: missed.has(id) ? 1 : 0, recallType: 'recognition', producedUnaided: false });
      window.dispatchEvent(new CustomEvent('keepvocab:progress'));
      feedbackTimer = window.setTimeout(() => {
        if (disposed) return;
        matched.add(id); resetPair();
        if (matched.size === round.length) complete();
        else updateAnimatedLayout(container, render, { selector: '.match-tile', keys: n => [`${n.dataset.matchKind}:${n.dataset.matchId}`], preserveAnchor: false });
      }, 380);
    } else {
      mistakes += 1; missed.add(selectedTerm); missed.add(selectedDef);
      recordExerciseResult({ wordId: selectedTerm, exerciseType: 'match-sprint', correct: false, responseTimeMs, hintsUsed: 0, recallType: 'recognition', producedUnaided: false, confusedWithWordId: selectedDef });
      wrongPair = { term: selectedTerm, definition: selectedDef }; render();
      feedbackTimer = window.setTimeout(() => { if (!disposed) { resetPair(); if (window.location.hash === '#match') render(); } }, 390);
    }
  }

  function render() {
    if (disposed) return;
    const tile = (w, kind, i) => {
      const sel = (kind === 'term' ? selectedTerm : selectedDef) === w.id;
      const cls = `match-tile ${kind}${sel ? ' selected' : ''}${wrongPair?.[kind] === w.id ? ' wrong' : ''}${correctPair === w.id ? ' correct-match' : ''}${animateBoard ? ' tile-enter' : ''}`;
      const body = kind === 'term' ? `<strong>${escapeHtml(w.word)}</strong><small>${escapeHtml(w.partOfSpeech || 'unknown')}</small>` : `<span>${escapeHtml(definitionForLearning(w))}</span>`;
      return `<button class="${cls}" style="--match-delay:${Math.min(i, 6) * 35}ms" data-match-kind="${kind}" data-match-id="${escapeHtml(w.id)}" aria-pressed="${sel}"${resolving ? ' disabled' : ''}>${body}${correctPair === w.id ? '<i class="fa-solid fa-check match-correct-check" aria-hidden="true"></i>' : ''}</button>`;
    };
    renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card match-shell"><div class="practice-topline"><button class="status-pill offline practice-exit" id="match-exit" aria-label="Back to Today"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i><span class="practice-exit-label">Back to Today</span></button><span>${matched.size} of ${round.length} pairs</span><strong id="match-timer">${elapsedSeconds}s</strong></div>${renderPracticeProgress({ completed: matched.size, total: round.length, label: 'Matched pairs' })}<div class="match-intro"><div class="practice-icon match-icon"><i class="fa-solid fa-stopwatch"></i></div><div><h2>Match Sprint</h2><p>Tap a word, then tap its exact meaning. The most difficult meanings appear first.</p></div><span>${mistakes} mistake${mistakes === 1 ? '' : 's'}</span></div><div class="match-board" aria-label="Word and definition matching board"><div class="match-column"><h3>Words</h3>${getUnmatchedWords(terms, matched).map((w, i) => tile(w, 'term', i)).join('')}</div><div class="match-column"><h3>Meanings</h3>${getUnmatchedWords(definitions, matched).map((w, i) => tile(w, 'definition', i)).join('')}</div></div></div></section>`, { key: 'match' });
    animateBoard = false;
    container.querySelector('#match-exit').addEventListener('click', () => go('dashboard', onNavigate));
    container.querySelectorAll('[data-match-kind]').forEach(btn => btn.addEventListener('click', () => {
      if (resolving) return;
      const { matchKind, matchId } = btn.dataset;
      if (!selectedTerm && !selectedDef) attemptStartedAt = performance.now();
      if (matchKind === 'term') selectedTerm = selectedTerm === matchId ? null : matchId; else selectedDef = selectedDef === matchId ? null : matchId;
      if (selectedTerm && selectedDef) return evaluate();
      render();
      [...container.querySelectorAll('[data-match-kind]')].find(t => t.dataset.matchKind === matchKind && t.dataset.matchId === matchId)?.focus({ preventScroll: true });
    }));
  }
  render();
}
