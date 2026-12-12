import { definitionForLearning } from '../services/learningDefinitions.js?v=18908';
import { bindClicks, comboShellClasses, emitPracticeOutcome, renderAnswerFeedback, renderChoiceGrid, renderComboBadge, renderPracticeFrame, renderPracticeHeader, showPracticeNotice } from './PracticeElements.js?v=18915';
import { driveSync } from '../services/driveSync.js?v=18908';
import { findRelevantImages, imageSelectionPatch, imageSenseFingerprint, imageUrlsForWords, prepareImageScenes, updateImageFeedback } from '../services/imageSearch.js?v=18908';
import { imageReplacementLabels } from '../services/imagePolicy.js';
import { recordImagePreference } from '../services/imageLearning.js?v=18908';
import { evaluateChoiceAnswer, recordExerciseResult } from '../services/exerciseResult.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { ensureDailyStudyPlan, getActivePracticeWords, recordModeWordSelections, selectModeWords, stableWordChoices } from '../services/wordSelection.js?v=18908';
import { shuffleItems as shuffle } from '../utils/collections.js';
import { navigateTo as go } from '../utils/navigation.js';
import { safeImageSourceUrl, safeImageUrl, savedWordImage as savedImage } from '../utils/imageUrls.js';

export async function renderVisualMatchMode(container, onNavigate) {
  const owner = (container.visualMatchOwner = {}), isCurrent = () => container.visualMatchOwner === owner && window.location.hash === '#visual';
  const notebook = driveSync.getActiveNotebook(), allWords = getActivePracticeWords(driveSync), dashboard = () => go('dashboard', onNavigate);
  const words = selectModeWords(allWords, { mode: 'visual-match', limit: 10, settings: ensureDailyStudyPlan(driveSync), useDailyPlan: true, allowCompletedPlanWords: true, minWords: 2 });
  if (words.length < 2) {
    const hasVocab = new Set(allWords.map(w => w.word.toLowerCase())).size >= 2;
    return showPracticeNotice(container, { icon: 'fa-images', title: hasVocab ? 'Fewer than 2 words ready' : 'Add at least two words', detail: hasVocab ? 'Visual Match needs two words ready for review. Recently recalled words are resting; Practice can use any remaining word.' : 'Visual Match needs multiple choices from the active month.', actions: [{ id: 'visual-back', label: 'Back to Today', run: dashboard }] });
  }
  const prepared = words.map(word => ({ word, image: savedImage(word) })).filter(x => x.image), missing = words.filter(word => !savedImage(word));
  const reserved = new Set(prepared.flatMap(x => [x.image.url, x.image.sourceUrl]).filter(Boolean));
  const sameSense = word => { const latest = driveSync.getWords().find(x => x.id === word.id); return latest && imageSenseFingerprint(latest) === imageSenseFingerprint(word) ? latest : null; };

  async function prepareImagesAutomatically() {
    container.innerHTML = `<section class="full-view-stack"><div class="spec-card useful-empty-state visual-auto-loader"><i class="fa-solid fa-images fa-beat-fade"></i><h2>Preparing visual cues automatically</h2><p id="visual-auto-status">Matching images to the exact meanings in ${escapeHtml(notebook)}…</p><div class="review-progress visual-auto-progress"><span id="visual-auto-progress" style="width:0%"></span></div><span class="muted-label">You can replace any suggestion during the exercise.</span><button class="status-pill offline" id="visual-auto-exit">Back to Today</button></div></section>`;
    container.querySelector('#visual-auto-exit').addEventListener('click', dashboard);
    const sceneWords = await prepareImageScenes(missing, { aiScenes: false });
    if (!isCurrent()) return;
    for (const w of sceneWords) if (w.imageScenes && sameSense(w)) driveSync.updateWord(w.id, { imageScenes: w.imageScenes });
    let nextIndex = 0, completed = 0;
    const worker = async () => {
      while (nextIndex < missing.length) {
        const word = sceneWords[nextIndex++], candidates = await findRelevantImages(word, { aiScenes: false, excludeUrls: reserved });
        if (!isCurrent()) return;
        if (!sameSense(word)) continue;
        const image = candidates.find(c => safeImageUrl(c.url) && !c.ml?.belowThreshold && !reserved.has(c.url) && !reserved.has(c.sourceUrl));
        if (image) { reserved.add(image.url); reserved.add(image.sourceUrl); prepared.push({ word: driveSync.updateWord(word.id, imageSelectionPatch(image)), image }); }
        completed += 1;
        const st = container.querySelector('#visual-auto-status'), pr = container.querySelector('#visual-auto-progress');
        if (st) st.textContent = `Prepared ${completed} of ${missing.length}: ${word.word}`;
        if (pr) pr.style.width = `${Math.round(completed / missing.length * 100)}%`;
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, missing.length) }, worker));
    if (!isCurrent()) return;
    if (prepared.length >= 2) return startGame();
    const first = missing.find(w => !prepared.some(x => x.word.id === w.id));
    showPracticeNotice(container, { icon: 'fa-image', title: 'Not enough automatic suggestions', detail: `Visual Match found ${prepared.length} usable cue${prepared.length === 1 ? '' : 's'}. Choose another app-proposed image in Library or refine the search for one more word.`, actions: [...(first ? [{ id: 'visual-manual-search', label: 'Refine suggestions', run: () => renderImageChooser(missing.indexOf(first), first) }] : []), { id: 'visual-library', label: 'Open library', secondary: Boolean(first), run: () => go('library', onNavigate) }, { id: 'visual-dashboard', label: 'Back to Today', secondary: true, run: dashboard }] });
  }

  async function renderImageChooser(position = 0, forcedWord = null, searchOverride = '') {
    if (!forcedWord && (prepared.length >= 2 || position >= missing.length)) return prepared.length >= 2 ? startGame() : showPracticeNotice(container, { icon: 'fa-image', title: 'Choose two visual cues', detail: "No suitable public images were selected. Open Library and choose from KeepVocab's proposed images.", actions: [{ id: 'visual-library', label: 'Open library', run: () => go('library', onNavigate) }, { id: 'visual-dashboard', label: 'Back to Today', secondary: true, run: dashboard }] });
    const word = forcedWord || missing[position], query = searchOverride || word.imageSearchQuery || '';
    container.innerHTML = `<section class="full-view-stack"><div class="spec-card useful-empty-state"><i class="fa-solid fa-images fa-beat-fade"></i><h2>Finding images for “${escapeHtml(word.word)}”</h2><p>${escapeHtml(word.partOfSpeech || 'unknown')}: ${escapeHtml(word.definition)}</p></div></section>`;
    const candidates = (await findRelevantImages(word, { aiScenes: false, extraQueries: query ? [query] : [], onlyExtraQueries: Boolean(searchOverride), excludeUrls: new Set(imageUrlsForWords(driveSync.getWords())) })).filter(img => safeImageUrl(img?.url));
    if (!isCurrent()) return;
    const grid = candidates.length ? `<div class="image-candidate-grid">${candidates.map((img, i) => `<button data-image-candidate="${i}"><img src="${escapeHtml(safeImageUrl(img.thumbnailUrl) || safeImageUrl(img.url))}" alt="${escapeHtml(img.title)}" loading="lazy" decoding="async"><span>${escapeHtml(img.title)}</span></button>`).join('')}</div>` : '<div class="status-list-empty"><i class="fa-solid fa-image"></i><span>No suitable app-proposed images were found for this meaning.</span></div>';
    container.innerHTML = `<section class="full-view-stack"><div class="spec-card image-picker-shell"><div class="practice-topline"><button class="status-pill offline" id="visual-setup-exit"><i class="fa-solid fa-arrow-left"></i> Dashboard</button><span>${forcedWord ? 'Replace visual cue' : `Visual setup ${position + 1} of ${missing.length}`}</span><strong>${prepared.length} selected</strong></div><div class="image-picker-intro"><div class="card-tag"><i class="fa-solid fa-wand-magic-sparkles"></i> Build a personal visual mnemonic</div><h2>Choose an image for “${escapeHtml(word.word)}” <small>(${escapeHtml(word.partOfSpeech || 'unknown')})</small></h2><p>${escapeHtml(word.definition)}</p></div><form class="visual-search-form" id="visual-search-form"><input id="visual-search-input" value="${escapeHtml(query)}" placeholder="Optional extra visual clue" aria-label="Image search terms"><button class="btn-green-solid">Search this meaning</button></form>${grid}<div class="inline-actions"><button class="status-pill offline" id="visual-skip-image">${forcedWord ? 'Keep current image' : 'Skip this word'}</button>${!forcedWord && prepared.length >= 2 ? `<button class="btn-green-solid" id="visual-start-ready">Start with ${prepared.length} images</button>` : ''}</div><p class="image-license-note">Search combines the spelling with its selected definition. Refine the terms until the picture represents this exact meaning.</p></div></section>`;
    bindClicks(container, { '#visual-setup-exit': dashboard, '#visual-skip-image': () => (forcedWord ? startGame() : renderImageChooser(position + 1)), '#visual-start-ready': startGame });
    container.querySelector('#visual-search-form').addEventListener('submit', e => { e.preventDefault(); const q = container.querySelector('#visual-search-input').value.trim(); if (q) renderImageChooser(position, forcedWord, q); });
    container.querySelectorAll('[data-image-candidate]').forEach(btn => btn.addEventListener('click', () => {
      const image = candidates[Number(btn.dataset.imageCandidate)], latest = sameSense(word);
      if (!latest) return;
      const previous = latest.imageUrl ? { url: latest.imageUrl, sourceUrl: latest.imageSourceUrl, searchQuery: latest.imageSearchQuery, ...(latest.imageMl ? { ml: latest.imageMl } : {}) } : null;
      const labels = imageReplacementLabels(latest, previous, image), fb = { ...latest };
      for (const l of labels) fb.imageFeedback = updateImageFeedback(fb, l.action, l.image);
      driveSync.updateWord(word.id, { ...imageSelectionPatch(image, query), ...(image?.ml ? { imageMl: image.ml } : {}), ...(labels.length ? { imageFeedback: fb.imageFeedback } : {}) });
      for (const l of labels) void recordImagePreference(l.word, l.action, l.image).catch(() => {});
      if (forcedWord) return renderVisualMatchMode(container, onNavigate);
      prepared.push({ word: { ...word, imageUrl: image.url }, image });
      renderImageChooser(position + 1);
    }));
  }

  function startGame() {
    const queue = shuffle(prepared), choiceState = { targetId: null, options: [] };
    recordModeWordSelections(driveSync, queue.map(x => x.word), { mode: 'visual-match' });
    let index = 0, score = 0, combo = 0, selectedId = null, startedAt = performance.now();
    function render() {
      if (index >= queue.length) return showPracticeNotice(container, { complete: true, title: 'Visual session complete', detail: `You matched ${score} of ${queue.length} image–word pairs. Missed meanings will be prioritized next time.`, actions: [{ id: 'visual-again', label: 'Practice again', run: () => renderVisualMatchMode(container, onNavigate) }, { id: 'visual-done', label: 'Back to Today', secondary: true, run: dashboard }] });
      const target = queue[index], sourceUrl = safeImageSourceUrl(target.image.sourceUrl), options = stableWordChoices(choiceState, target.word, allWords), answered = selectedId !== null, correct = evaluateChoiceAnswer(target.word.id, selectedId);
      const caption = `${sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer">Image source</a>` : ''}${target.image.attribution ? `${sourceUrl ? ' · ' : ''}${escapeHtml(target.image.attribution)}` : ''}${target.image.license ? ` · ${escapeHtml(target.image.license)}` : ''}`;
      renderPracticeFrame(container, `<section class="full-view-stack"><div class="spec-card practice-shell visual-shell${comboShellClasses(combo)}">${renderPracticeHeader({ exitId: 'visual-exit', current: index, total: queue.length, score, answered })}<div class="visual-prompt"><div class="duo-stage-heading"><p>Which word best matches this image?</p>${renderComboBadge(combo)}</div><figure><img src="${escapeHtml(safeImageUrl(target.image.url))}" alt="Visual clue"><figcaption>${caption}</figcaption></figure><button class="status-pill offline" id="visual-change-cue"><i class="fa-solid fa-rotate"></i> Change automatic suggestion</button>${renderChoiceGrid({ options, targetId: target.word.id, selectedId, attribute: 'data-visual-choice' })}${renderAnswerFeedback({ answered, correct, answer: target.word.word, detail: definitionForLearning(target.word), nextId: 'visual-next', nextLabel: index + 1 === queue.length ? 'See result' : 'Next image' })}</div></div></section>`, { key: `visual:${index}`, result: answered ? (correct ? 'correct' : 'incorrect') : '' });
      bindClicks(container, { '#visual-exit': dashboard, '#visual-change-cue': () => renderImageChooser(0, target.word), '#visual-next': () => { index += 1; selectedId = null; choiceState.targetId = null; startedAt = performance.now(); render(); } });
      container.querySelectorAll('[data-visual-choice]').forEach(btn => btn.addEventListener('click', () => {
        if (selectedId !== null) return;
        selectedId = btn.dataset.visualChoice;
        const isCorrect = evaluateChoiceAnswer(target.word.id, selectedId);
        if (isCorrect) { score += 1; combo += 1; } else combo = 0;
        recordExerciseResult({ wordId: target.word.id, exerciseType: 'visual-match', correct: isCorrect, responseTimeMs: performance.now() - startedAt, hintsUsed: 0, recallType: 'recognition', producedUnaided: false, confusedWithWordId: isCorrect ? '' : selectedId });
        emitPracticeOutcome(isCorrect, combo); render();
      }));
    }
    render();
  }
  if (missing.length) prepareImagesAutomatically(); else startGame();
}
