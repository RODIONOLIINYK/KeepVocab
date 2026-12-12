import { escapeHtml } from '../utils/html.js';
import { dismissComboCelebration, showComboCelebration } from './ComboCelebration.js?v=18917';
import { isSpeechActive, onSpeechStateChange } from '../services/speechService.js?v=18912';
import { playInteractionSound } from '../services/interactionSound.js?v=18908';
import { isUkrainianTranslationEnabled } from '../services/translationSettings.js?v=18908';

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
const frameStates = new WeakMap(), talkingMascots = new WeakMap();
const ENCOURAGEMENT = { 'free-recall': 'Recalled without a hint', 'listening-recall': 'You heard it correctly', productive: 'You used the meaning', context: 'You found the right fit' };

export const renderPracticeBurst = () => '<span class="practice-burst" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>';
export const renderVoiceWave = () => '<span class="duo-voice-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>';
export const comboShellClasses = (combo = 0) => (combo >= 3 ? ' is-hot-combo' : '');
export const renderTranslationHint = word => isUkrainianTranslationEnabled() && word?.translationLanguage === 'uk' && word?.translation ? `<p class="word-translation" lang="uk">${escapeHtml(word.translation)}</p>` : '';

export function focusPracticeInput(input, { allowTouch = false } = {}) {
  if (!input) return;
  const touch = globalThis.matchMedia?.('(pointer: coarse)').matches === true;
  if (!touch || allowTouch) input.focus({ preventScroll: !touch });
}

const progressFraction = fill => { const w = fill?.parentElement?.getBoundingClientRect().width; return w ? fill.getBoundingClientRect().width / w : 0; };
function animateProgress(fill, from) {
  const to = progressFraction(fill);
  if (to && Math.abs(from - to) >= 0.001) fill.animate?.([{ scale: `${from / to} 1` }, { scale: '1 1' }], { duration: 440, easing: 'cubic-bezier(.16, .85, .24, 1)' });
}

export function updatePracticeProgress(rail, completed, total) {
  const fill = rail.querySelector('span'), from = progressFraction(fill);
  fill.getAnimations?.().forEach(a => a.cancel());
  rail.setAttribute('aria-valuemax', String(total));
  rail.setAttribute('aria-valuenow', String(completed));
  fill.style.width = `${total ? Math.round(completed / total * 100) : 0}%`;
  if (!reducedMotion()) animateProgress(fill, from);
}

export function renderPracticeFrame(container, markup, { key, result = '', step = '' }) {
  const prev = frameStates.get(container.firstElementChild), motion = !reducedMotion(), sel = '.practice-progress > span';
  const from = prev && motion ? progressFraction(container.querySelector(sel)) : 0;
  const hadFocus = container.contains?.(container.ownerDocument?.activeElement);
  talkingMascots.get(container)?.();
  container.innerHTML = markup;
  const node = container.firstElementChild;
  if (!node) return;
  frameStates.set(node, { key, result, step });
  if (result === 'incorrect' && result !== prev?.result) dismissComboCelebration();
  const stepMotion = typeof step === 'number' ? (step > (prev?.step || 0) ? 'place' : '') : step;
  node.dataset.practiceMotion = prev?.key !== key ? 'enter' : result !== prev.result && result ? result : step !== prev.step ? stepMotion : '';
  if (motion) animateProgress(node.querySelector(sel), from);
  if (result && result !== prev?.result) {
    const next = node.querySelector('[data-practice-continue]');
    if (hadFocus) next?.focus({ preventScroll: true });
    if (globalThis.matchMedia?.('(max-width: 560px)').matches) next?.scrollIntoView({ block: 'nearest' });
  }
}

export function practiceProgress({ current = 0, total = 0, answered = false, score = 0 } = {}) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  const completed = Math.min(count, Math.max(0, Math.floor(Number(current) || 0) + (answered ? 1 : 0)));
  const status = answered && count >= 4 && completed === Math.ceil(count / 2) ? 'Halfway through'
    : answered && count >= 4 && completed === count - 1 ? 'One exercise left' : `${Math.max(0, Number(score) || 0)} correct`;
  return { completed, percent: count ? Math.round(completed / count * 100) : 0, status };
}

export const answerEncouragement = ({ correct, recallType = 'recognition', hintsUsed = 0 } = {}) =>
  !correct ? 'Not quite' : hintsUsed > 0 ? 'Correct — with a hint' : (ENCOURAGEMENT[recallType] || 'You matched the meaning');

export const renderPracticeProgress = ({ completed, total, label = 'Exercise progress' }) =>
  `<div class="review-progress practice-progress" role="progressbar" aria-label="${escapeHtml(label)}" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}"><span style="width:${total ? Math.round(completed / total * 100) : 0}%"></span></div>`;

export function renderPracticeHeader({ exitId, label, current, total, score, answered = false }) {
  const { completed, status } = practiceProgress({ current, total, score, answered });
  return `<div class="practice-topline"><button class="status-pill offline practice-exit" id="${escapeHtml(exitId)}" aria-label="Back to Today"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i><span class="practice-exit-label">Back to Today</span></button><span>${escapeHtml(label ? `${label} · ` : '')}${current + 1} of ${total}</span><strong>${escapeHtml(status)}</strong></div>${renderPracticeProgress({ completed, total })}`;
}

export function renderChoiceGrid({ options, targetId, selectedId = null, attribute = 'data-choice' }) {
  const answered = selectedId !== null;
  return `<div class="choice-grid">${options.map(o => {
    const state = answered ? (o.id === targetId ? 'correct' : o.id === selectedId ? 'incorrect' : '') : '';
    const icon = state ? `<i class="fa-solid ${state === 'correct' ? 'fa-check' : 'fa-xmark'} choice-result-icon" aria-hidden="true"></i>` : '';
    return `<button class="choice-button${state ? ` ${state}` : ''}" ${attribute}="${escapeHtml(o.id)}" data-sound="none" ${answered ? 'disabled' : ''}><span>${escapeHtml(o.word)}</span>${icon}</button>`;
  }).join('')}</div>`;
}

export function renderAnswerFeedback({ answered, correct, answer, detail = '', nextId, nextLabel, recallType = 'recognition', hintsUsed = 0 }) {
  if (!answered) return '';
  const state = correct ? 'correct' : 'incorrect', msg = correct ? escapeHtml(detail) : `The correct answer is <b>${escapeHtml(answer)}</b>. ${escapeHtml(detail)}`;
  return `<aside class="practice-answer-tray ${state}"><div class="answer-feedback-card ${state}" role="status"><i class="fa-solid ${correct ? 'fa-check' : 'fa-xmark'} answer-feedback-icon" aria-hidden="true"></i><div><strong>${escapeHtml(answerEncouragement({ correct, recallType, hintsUsed }))}</strong><span>${msg}</span></div></div><button class="btn-green-solid" data-practice-continue id="${escapeHtml(nextId)}">${escapeHtml(nextLabel)}</button></aside>`;
}

export function renderPracticeNotice({ title, detail, actions, complete = false, loading = false, icon = '', image = '' }) {
  const visual = icon ? `<i class="fa-solid ${icon}"></i>` : `<img class="${loading ? 'practice-mascot' : 'mascot-result'}" src="${image || `assets/keepvocab-sprig-${complete ? 'celebrate' : 'thinking'}.webp`}" alt="">`;
  return `<section class="full-view-stack"><div class="spec-card useful-empty-state${complete ? ' mode-complete practice-completion' : ''}"${loading ? ' aria-live="polite" aria-busy="true"' : ''}>${visual}<h2>${escapeHtml(title)}</h2><p>${escapeHtml(detail)}</p><div class="inline-actions">${actions.map(({ id, label, secondary }) => `<button class="${secondary ? 'status-pill offline' : 'btn-green-solid'}" id="${escapeHtml(id)}">${escapeHtml(label)}</button>`).join('')}</div></div></section>`;
}

export const bindClicks = (container, handlers) => { for (const [sel, fn] of Object.entries(handlers)) container.querySelector(sel)?.addEventListener('click', fn); };
export function showPracticeNotice(container, opts) {
  container.innerHTML = renderPracticeNotice(opts);
  for (const action of opts.actions || []) container.querySelector(`#${action.id}`)?.addEventListener('click', action.run);
}

export function emitPracticeOutcome(correct, combo = 0) {
  if (!correct || !showComboCelebration(combo)) playInteractionSound(correct ? 'correct' : 'wrong', { combo });
  window.dispatchEvent(new CustomEvent('keepvocab:progress'));
}

export function updateUseItShell(exerciseRoot, { combo, completed, total, correct }) {
  const shell = exerciseRoot.parentElement, rail = shell?.querySelector('.practice-progress');
  shell?.classList.toggle('is-hot-combo', combo >= 3);
  if (rail) updatePracticeProgress(rail, completed, total);
  emitPracticeOutcome(correct, combo);
}

export function formatMemoryBoost(transition) {
  const afterDays = Number(transition?.after?.scheduled_days || 0);
  if (!(afterDays >= 1)) return '';
  const after = Math.round(afterDays), before = Math.round(Number(transition?.before?.scheduled_days || 0));
  return before >= 1 && after > before ? `Memory boosted · ${before}d → ${after}d` : `Next review in ${after} ${after === 1 ? 'day' : 'days'}`;
}

export const renderTalkingSprig = (mood = 'thinking') => mood === 'celebrate'
  ? '<img class="sprig-talk-frame is-celebrate" src="assets/keepvocab-sprig-celebrate.webp" alt="" aria-hidden="true" width="112" height="112">'
  : '<span class="sprig-talk-stage" aria-hidden="true"><img class="sprig-talk-frame is-closed" src="assets/keepvocab-sprig-talk-closed.webp" alt="" width="112" height="112"><img class="sprig-talk-frame is-open" src="assets/keepvocab-sprig-talk-open.webp" alt="" width="112" height="112"></span>';

export function renderComboBadge(combo = 0) {
  const count = Math.floor(Number(combo) || 0);
  if (count < 3) return '';
  const tier = count >= 15 ? ' is-legend' : count >= 10 ? ' is-super' : count >= 5 ? ' is-blaze' : '';
  return `<span class="duo-combo-badge${tier}"><i class="fa-solid ${count >= 15 ? 'fa-wand-magic-sparkles' : 'fa-fire'}" aria-hidden="true"></i> ${count} in a row</span>`;
}

export function renderPracticeMascot({ heading = '', bubbleHtml = '', answered = false, correct = false, combo = 0, retry = false, talking = false } = {}) {
  const mood = answered ? (correct ? 'celebrate' : 'encourage') : 'thinking';
  const asset = mood === 'celebrate' ? 'assets/keepvocab-sprig-celebrate.webp' : mood === 'encourage' ? 'assets/keepvocab-sprout-mascot.webp' : 'assets/keepvocab-sprig-thinking.webp';
  const badge = combo >= 3 ? renderComboBadge(combo) : retry ? '<span class="duo-retry-badge"><i class="fa-solid fa-rotate-right" aria-hidden="true"></i> Previous mistake</span>' : '';
  const mascot = talking ? `<button type="button" class="duo-prompt-mascot duo-talking-mascot" data-sprig-talk data-sound="none" aria-label="Tap Sprig to replay pronunciation">${renderTalkingSprig(mood)}</button>` : `<img class="duo-prompt-mascot" src="${asset}" alt="" aria-hidden="true" width="108" height="108">`;
  return `<div class="duo-stage-heading">${heading ? `<h2>${escapeHtml(heading)}</h2>` : ''}${badge}</div><div class="duo-prompt-row is-${mood}${talking ? ' has-talking-mascot' : ''}${talking && isSpeechActive() ? ' is-talking' : ''}"><div class="practice-sprig">${mascot}${correct && answered ? renderPracticeBurst() : ''}</div><div class="duo-speech-bubble">${bubbleHtml}</div></div>`;
}

export function bindTalkingMascot(container, onReplay = null) {
  const row = container?.querySelector('.duo-prompt-row');
  if (!row) return () => {};
  if (typeof onReplay === 'function') row.querySelector('[data-sprig-talk]')?.addEventListener('click', () => onReplay());
  talkingMascots.get(container)?.();
  let unsubscribe = () => {};
  const cleanup = () => { unsubscribe(); if (talkingMascots.get(container) === cleanup) talkingMascots.delete(container); };
  const sync = ({ speaking } = {}) => (!container.contains?.(row) && row.isConnected === false) ? cleanup() : row.classList.toggle('is-talking', Boolean(speaking));
  sync({ speaking: isSpeechActive() });
  unsubscribe = onSpeechStateChange(sync);
  talkingMascots.set(container, cleanup);
  return cleanup;
}

export const renderListeningBubble = ({ listenId, slowId, ariaLabel = 'Play the word', copyHtml = '' }) =>
  `<div class="duo-bubble-audio"><button type="button" class="audio-btn-circle" id="${listenId}" aria-label="${escapeHtml(ariaLabel)}"><i class="fa-solid fa-volume-high"></i></button>${renderVoiceWave()}<button type="button" class="status-pill offline" id="${slowId}" data-sound="none"><i class="fa-solid fa-gauge-simple"></i> Slow</button></div>${copyHtml}`;

export function bindListeningControls(container, { listenId, slowId, onPlay }) {
  const listenBtn = container.querySelector(`#${listenId}`);
  bindClicks(container, { [`#${listenId}`]: e => onPlay(0.95, e.currentTarget), [`#${slowId}`]: e => onPlay(0.72, e.currentTarget) });
  bindTalkingMascot(container, () => onPlay(0.95, listenBtn));
}

export const renderSentenceBubble = (word, puzzle) =>
  `<div class="duo-bubble-word-row"><strong>${escapeHtml(word.word)}</strong><span class="duo-bubble-tags"><span class="review-pos-hint">${escapeHtml(word.partOfSpeech || 'word')}</span>${puzzle.source === 'ai' ? '<span class="duo-source-chip"><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> AI sentence</span>' : ''}</span></div><p class="duo-bubble-copy">${escapeHtml(puzzle.definition)}</p>`;

export function nextSentenceHint(puzzle, chosenIds) {
  if (!puzzle) return null;
  const byId = new Map(puzzle.tiles.map(t => [t.id, t])), prefix = [];
  for (let i = 0; i < puzzle.targetTokens.length; i += 1) {
    const expected = puzzle.targetTokens[i];
    if (byId.get(chosenIds[i])?.text === expected) { prefix.push(chosenIds[i]); continue; }
    const next = puzzle.tiles.find(t => !t.isDistractor && t.text === expected && !prefix.includes(t.id));
    return next ? [...prefix, next.id] : null;
  }
  return null;
}

export function renderSentencePuzzleStage({ puzzle, chosenIds, answered, correct, prefix, feedbackHtml = '' }) {
  const byId = new Map(puzzle.tiles.map(t => [t.id, t])), chosenSet = new Set(chosenIds), chosen = chosenIds.map(id => byId.get(id)).filter(Boolean);
  const opening = puzzle.opening ? `<span class="sentence-tile is-locked" aria-label="Sentence opening">${escapeHtml(puzzle.opening)}</span>` : '';
  const tray = `<div class="sentence-answer-tray${answered ? (correct ? ' is-correct' : ' is-incorrect') : ''}" id="sentence-tray" aria-label="Your assembled sentence">${opening}${chosen.length ? chosen.map(t => `<button type="button" class="sentence-tile is-placed" data-remove-tile="${escapeHtml(t.id)}" ${answered ? 'disabled' : ''}>${escapeHtml(t.text)}</button>`).join('') : `<span class="sentence-tray-placeholder">${puzzle.opening ? 'Tap the phrase tiles below to finish the sentence.' : 'Tap the phrase tiles below in order.'}</span>`}</div>`;
  if (answered) return tray + feedbackHtml;
  const bank = `<div class="sentence-tile-bank" role="group" aria-label="Phrase bank">${puzzle.tiles.map(t => { const u = chosenSet.has(t.id); return `<button type="button" class="sentence-tile${u ? ' is-used' : ''}" data-pick-tile="${escapeHtml(t.id)}" ${u ? 'disabled aria-hidden="true" tabindex="-1"' : ''}>${escapeHtml(t.text)}</button>`; }).join('')}</div>`;
  return `${tray}${bank}<div class="sentence-controls"><button type="button" class="status-pill offline" id="${prefix}-hint"><i class="fa-solid fa-lightbulb" aria-hidden="true"></i> Hint</button><button type="button" class="status-pill offline" id="${prefix}-clear" ${chosen.length ? '' : 'disabled'}>Clear</button><button type="button" class="btn-green-solid" id="${prefix}-check" data-sound="none" ${chosen.length === puzzle.targetTokens.length ? '' : 'disabled'}>Check</button></div>`;
}

export function bindSentencePuzzleControls(container, { prefix, puzzle, chosenIds, answered, onUpdate, onHint, onCheck }) {
  if (answered || !puzzle) return;
  container.querySelectorAll('[data-pick-tile]').forEach(btn => btn.addEventListener('click', () => { if (btn.dataset.pickTile && !chosenIds.includes(btn.dataset.pickTile)) onUpdate([...chosenIds, btn.dataset.pickTile]); }));
  container.querySelectorAll('[data-remove-tile]').forEach(btn => btn.addEventListener('click', () => { if (btn.dataset.removeTile) onUpdate(chosenIds.filter(id => id !== btn.dataset.removeTile)); }));
  bindClicks(container, {
    [`#${prefix}-clear`]: () => onUpdate([]),
    [`#${prefix}-hint`]: () => { const next = nextSentenceHint(puzzle, chosenIds); if (next) { onHint?.(); onUpdate(next); } },
    [`#${prefix}-check`]: () => { if (chosenIds.length === puzzle.targetTokens.length) onCheck(); }
  });
}
