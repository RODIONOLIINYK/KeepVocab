import { fallbackImageSearchPlan, hasGeminiSceneDescription, imageChoiceLabels, MAX_IMAGE_CANDIDATES } from '../services/imagePolicy.js';
import { recordImagePreference } from '../services/imageLearning.js?v=18908';
import { isUkrainianTranslationEnabled } from '../services/translationSettings.js?v=18908';
import { driveSync, getCurrentMonthNotebookTitle } from '../services/driveSync.js?v=18908';
import { speakWord } from '../services/speechService.js?v=18912';
import { clearImageSelectionPatch, findRelevantImages, prepareImageScenes, imageSenseFingerprint, getImageProviderSettings, imageSelectionPatch, imageUrlsForWords, updateImageFeedback, imageIdentityKeys } from '../services/imageSearch.js?v=18908';
import { sanitizeExistingExamples } from '../services/exampleSearch.js?v=18908';
import { getPracticeReadiness } from '../services/reminderService.js?v=18908';
import { downloadFile, escapeHtml, on, onAll, safeDownloadName } from '../utils/html.js';
import { definitionForLearning, exampleForLearning, needsLearnerExplanation, withLearnerExplanations, meaningSupportFor, groupSimilarSenses, originalSenses } from '../services/learningDefinitions.js?v=18908';
import { recordMeaningJudgment } from '../services/localSenseGrouping.js';
import { renderMeaningExplanation, renderExplanationReview, renderInlineExplanation, applyReviewedExplanations } from './MeaningExplanation.js?v=18908';
import { mountImageReview, renderImageUncertaintyBadge } from './ImageReview.js?v=18908';
import { attachImagesSequentially } from '../services/bulkWords.js?v=18908';
import { animateDisclosures } from '../utils/disclosureMotion.js';
import { safeImageUrl, safeImageSourceUrl, savedWordImage } from '../utils/imageUrls.js';

const IMG_KEYS = ['imageUrl', 'imageSourceUrl', 'imageAttribution', 'imageLicense', 'imageSearchQuery'];
const plural = (n, s) => `${n} ${s}${n === 1 ? '' : 's'}`;

export const duplicateMeaningGroups = meanings => groupSimilarSenses(meanings.map(({ groupedSenses, mergedSenseIds, ...r }) => r)).filter(g => g.mergedSenseIds?.length > 1);
export const activeImageSearchQueries = concept => { const c = String(concept || '').trim(); return c ? [c] : []; };
export const imageUrlsUsedByOtherWords = (words, id) => imageUrlsForWords(words, { excludeWordId: id });
export const activeImageResultCandidates = (cur, results, limit = 9) => (Array.isArray(results) ? results : []).filter(i => i?.url && i.url !== cur?.url && (!cur?.sourceUrl || i.sourceUrl !== cur.sourceUrl)).slice(0, limit);
export const remainingImageCandidates = (cands, rejected) => { const urls = new Set(imageIdentityKeys(rejected)); return (cands || []).filter(i => !imageIdentityKeys(i).some(u => urls.has(u))); };

export async function imageFileToDataUrl(file, maxDimension = 1280) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file?.type)) throw new Error('Choose a JPEG, PNG, or WebP image.');
  if (Number(file.size || 0) > 10_000_000) throw new Error('Choose an image smaller than 10 MB.');
  const orig = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result || '')); r.onerror = () => rej(new Error('The selected image file could not be read.')); r.readAsDataURL(file); });
  const img = await new Promise((res, rej) => { const el = new Image(); el.onload = () => res(el); el.onerror = () => rej(new Error('The selected file is not a readable image.')); el.src = orig; });
  const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(img.naturalWidth * scale)), height: Math.max(1, Math.round(img.naturalHeight * scale)) });
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  const encoded = canvas.toDataURL('image/webp', 0.84);
  if (encoded.length > 4_000_000) throw new Error('This image is still too large after optimization. Choose a smaller file.');
  return encoded;
}

export function reusedImageUrls(words) {
  const counts = new Map();
  for (const w of words || []) { const u = String(w?.imageUrl || '').trim(); if (u) counts.set(u, (counts.get(u) || 0) + 1); }
  return new Set([...counts].filter(([, c]) => c > 1).map(([u]) => u));
}

export function groupWordCards(words) {
  const groups = new Map();
  for (const m of words || []) {
    const key = String(m?.word || '').trim().toLowerCase(); if (!key) continue;
    if (!groups.has(key)) groups.set(key, { word: m.word, meanings: [] });
    groups.get(key).meanings.push(m);
  }
  return [...groups.values()];
}

export function nextImageSuggestionState(scenes, activeConcept, page = 1) {
  const concepts = [...new Set((scenes || []).map(v => String(v || '').trim()).filter(Boolean))], curPage = Math.max(1, Math.floor(Number(page) || 1));
  if (!concepts.length) return { concept: String(activeConcept || '').trim(), page: curPage + 1, index: -1 };
  const idx = concepts.indexOf(String(activeConcept || '').trim()), next = idx < 0 ? 0 : (idx + 1) % concepts.length;
  return { concept: concepts[next], page: idx >= 0 && next === 0 ? curPage + 1 : curPage, index: next };
}

export function reviewedImagePatch(latest, reviewed, feedback = []) {
  const patch = Object.fromEntries(IMG_KEYS.map(k => [k, reviewed[k] || '']));
  for (const l of feedback.filter(f => f.word.id === reviewed.id && ['good', 'wrong'].includes(f.action))) patch.imageFeedback = updateImageFeedback({ ...latest, ...patch }, l.action, l.image);
  return patch;
}

export function renderLibraryView(container) {
  let month = (driveSync.getActiveNotebook() || getCurrentMonthNotebookTitle()).replace(/ Vocabulary$/, '');
  let query = '', filter = 'all', sort = 'recent', editId = null, editDraft = {}, deleteId = null;
  let expReview = [], expWordIds = new Set(), explaining = false, expStatus = '', expAbort = null;
  const expErrors = new Map(), expQuestions = new Map(), viewOwner = {}, providerSettings = getImageProviderSettings();
  container.libraryViewOwner = viewOwner;
  let reviewWords = null, reviewOriginals = new Map(), reviewCtrl = null, prepImages = false;
  let imgCands = [], imgPool = [], imgSeen = new Set(), imgLoading = false, imgError = '', selImg = null, removeImg = false;
  let imgQuery = '', dupImgs = new Set(), activeConcept = '', customConcept = '', scenes = [], imgReqId = 0, imgPage = 1, viewedImgs = new Map();
  const q = sel => container.querySelector(sel), owned = () => container.libraryViewOwner === viewOwner;
  const findWord = id => driveSync.getWords().find(w => w.id === id);
  const peerDefs = (all, w) => all.filter(i => i.id !== w.id && i.word.toLowerCase() === w.word.toLowerCase()).map(i => i.sourceDefinition || i.definition);

  async function loadImages(wordId, refresh = false) {
    if (refresh && imgCands.length < imgPool.length) { imgCands = imgPool.slice(0, imgCands.length + 9); return render(); }
    if (!refresh) { imgPool = []; imgSeen = new Set(); }
    const saved = findWord(wordId); let word = saved ? { ...saved, ...editDraft } : null; if (!word) return;
    const reqId = ++imgReqId, savedSense = imageSenseFingerprint(saved);
    const alive = () => owned() && q('#library-edit-form') && editId === wordId && reqId === imgReqId;
    const senseCurrent = () => {
      const latest = findWord(wordId); if (latest && imageSenseFingerprint(latest) === savedSense) return true;
      imgLoading = false; imgCands = []; selImg = null; viewedImgs.clear();
      imgError = 'This meaning changed while images loaded. Reopen it to refresh suggestions.'; render(); return false;
    };
    imgLoading = true; imgError = ''; render();
    const all = driveSync.getWords(), otherDefinitions = peerDefs(all, word), excludeUrls = [...imageUrlsUsedByOtherWords(all, wordId), ...imgSeen];
    word.otherDefinitions = [...new Set([...(word.otherDefinitions || []), ...otherDefinitions])];
    const customActive = Boolean(customConcept && activeConcept === customConcept), [prepared] = await prepareImageScenes([word]);
    if (!alive() || !senseCurrent()) return;
    const aiScenes = hasGeminiSceneDescription(prepared.imageScenes) ? prepared.imageScenes.scenes : [];
    scenes = [...new Set(aiScenes.length ? aiScenes : fallbackImageSearchPlan(word).map(i => i.prompt))].filter(Boolean).slice(0, 3);
    const latest = findWord(wordId);
    if (prepared.imageScenes && latest && imageSenseFingerprint(latest) === imageSenseFingerprint(word)) driveSync.updateWord(wordId, { imageScenes: prepared.imageScenes });
    word = prepared; if (refresh) imgPage += 1; render();
    const extraQueries = activeImageSearchQueries(activeConcept);
    const results = await findRelevantImages(word, { refresh, excludeUrls, extraQueries, onlyExtraQueries: Boolean(extraQueries.length), aiScenes: false, provider: providerSettings.provider, pexelsApiKey: providerSettings.pexelsApiKey, otherDefinitions, page: imgPage, limit: MAX_IMAGE_CANDIDATES });
    if (!alive() || !senseCurrent()) return;
    const savedImg = savedWordImage(word), curImg = !removeImg && savedImg ? { ...savedImg, title: word.imageAttribution || `Current image for ${word.word}`, attribution: word.imageAttribution || 'Current image', license: word.imageLicense || '', source: 'Current image', searchQuery: word.imageSearchQuery || activeConcept, imageKind: word.imageKind || 'external' } : null;
    const fresh = activeImageResultCandidates(curImg, results.filter(i => safeImageUrl(i?.url)), 45).filter(i => !imageIdentityKeys(i).some(k => imgSeen.has(k)));
    for (const i of fresh) for (const k of imageIdentityKeys(i)) imgSeen.add(k);
    imgPool = refresh ? [...imgPool, ...fresh] : fresh; imgCands = [...imgPool]; imgQuery = imgCands[0]?.searchQuery || activeConcept; imgLoading = false;
    imgError = imgCands.length ? '' : customActive ? 'No images matched this custom interpretation. Try a shorter, more concrete scene description.' : 'No suitable images were found for this concept and page. Try More images or choose another concept.';
    render();
  }

  function beginEditing(wordId) {
    imgReqId += 1; editId = wordId; editDraft = {}; deleteId = null; imgCands = []; imgPool = []; imgSeen = new Set(); viewedImgs.clear();
    imgLoading = false; imgError = ''; selImg = null; removeImg = false; imgQuery = '';
    customConcept = String(findWord(wordId)?.imageCustomConcept || ''); activeConcept = customConcept; scenes = []; imgPage = 1;
    render(); loadImages(wordId);
  }

  function selectedWords() {
    const qLower = query.toLowerCase();
    return [...driveSync.getWordsByMonthYear(month).filter(w => {
      if (qLower && !`${w.word} ${w.definition} ${definitionForLearning(w)} ${w.translation || ''} ${w.partOfSpeech}`.toLowerCase().includes(qLower)) return false;
      return filter === 'due' ? getPracticeReadiness([w]).readyNowCount > 0 : filter === 'mastered' ? w.mastered : filter === 'learning' ? !w.mastered : true;
    })].sort((a, b) => sort === 'alpha' ? a.word.localeCompare(b.word) : sort === 'due' ? new Date(a.nextReviewDate || 0) - new Date(b.nextReviewDate || 0) : new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  }

  function wordCard(group) {
    const word = group.meanings[0], duplicates = duplicateMeaningGroups(group.meanings);
    const meaningHtml = (m, idx) => {
      const url = safeImageUrl(m.imageUrl), dup = dupImgs.has(m.imageUrl), due = getPracticeReadiness([m]).readyNowCount > 0, ex = exampleForLearning(m), id = escapeHtml(m.id);
      return `<section class="library-meaning" data-meaning-id="${id}"><div class="library-meaning-heading"><span>Meaning ${idx + 1}</span><strong>${escapeHtml(m.partOfSpeech || 'word')}</strong></div>${url && !dup ? `<img class="library-word-image" src="${escapeHtml(url)}" alt="Visual cue for ${escapeHtml(m.word)} meaning ${idx + 1}">` : dup ? '<div class="duplicate-image-warning"><i class="fa-solid fa-images"></i><span><strong>Reused visual cue</strong>Choose a distinct image for this meaning.</span></div>' : ''}${renderMeaningExplanation(m)}${isUkrainianTranslationEnabled() && m.translationLanguage === 'uk' && m.translation ? `<p class="word-translation" lang="uk">${escapeHtml(m.translation)}</p>` : ''}${ex ? `<blockquote>“${escapeHtml(ex)}”</blockquote>` : ''}<div class="library-card-footer"><span>${m.mastered ? 'Mastered' : due ? 'Due now' : 'Learning'}</span></div>${deleteId === m.id ? `<div class="delete-confirm"><span>Delete this meaning of “${escapeHtml(m.word)}”?</span><button data-cancel-delete>Cancel</button><button data-confirm-delete="${id}">Delete</button></div>` : `<div class="library-card-actions"><button data-edit-word="${id}"><i class="fa-solid fa-pen"></i> Edit</button><button class="library-delete-action" data-delete-word="${id}"><i class="fa-solid fa-trash"></i> Delete</button><details class="library-card-menu" data-motion><summary>More <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary><div class="disclosure-body"><button data-explain-meaning="${id}" ${explaining ? 'disabled' : ''}><i class="fa-solid fa-lightbulb"></i> Understand meaning</button></div></details></div>`}${explaining && expWordIds.has(m.id) ? '<p class="meaning-help-status" role="status">Building a concrete explanation and example…</p>' : ''}${expErrors.has(m.id) ? `<p class="meaning-help-error" role="status">${escapeHtml(expErrors.get(m.id))}</p>` : ''}${expReview.length === 1 && expReview[0].original.id === m.id ? renderInlineExplanation(expReview[0], expQuestions.get(m.id)) : ''}</section>`;
    };
    return `<article class="library-word-card grouped" data-word="${escapeHtml(word.word)}"><div class="library-card-heading"><div><h3>${escapeHtml(word.word)}</h3><span>${plural(group.meanings.length, 'meaning')}${word.phonetic ? ` · ${escapeHtml(word.phonetic)}` : ''}</span></div><button class="audio-btn-circle" data-speak="${escapeHtml(word.word)}" data-audio-url="${escapeHtml(word.audioUrl || '')}" aria-label="Hear ${escapeHtml(word.word)}"><i class="fa-solid fa-volume-high"></i></button></div><div class="library-meaning-list">${group.meanings.map(meaningHtml).join('')}</div>${duplicates.map(d => `<div class="duplicate-meaning-review"><p>These ${d.mergedSenseIds.length} meanings can share one learner card: ${escapeHtml(d.definition)}</p><button class="status-pill offline" data-merge-meanings="${escapeHtml(d.mergedSenseIds.join('|'))}">Merge meanings and keep review history</button></div>`).join('')}</article>`;
  }

  async function requestExplanations(words, refresh = false, question = '', previousExplanation = null) {
    if (explaining) return;
    if (!words.length) { expStatus = 'No meanings need automatic repair. Open a word’s meaning guide whenever you want help.'; return render(); }
    const originals = words.map(w => ({ ...w }));
    if (originals.length === 1 && !refresh && !question && meaningSupportFor(originals[0])) { expReview = [{ original: originals[0], candidate: originals[0], selected: false, alreadySaved: true }]; expErrors.delete(originals[0].id); return render(); }
    const startMonth = month, ctrl = expAbort = new AbortController();
    expWordIds = new Set(originals.map(w => w.id)); originals.forEach(w => expErrors.delete(w.id));
    explaining = true; expReview = []; reviewWords = null; expStatus = originals.length > 1 ? `Preparing ${originals.length} meanings…` : ''; render();
    try {
      const res = await withLearnerExplanations({ senses: originals }, { force: true, requireSupport: true, refresh, question, previousExplanation, signal: ctrl.signal });
      if (ctrl.signal.aborted || !owned() || !q('#library-heading') || startMonth !== month) return;
      expReview = originals.flatMap(orig => {
        const cand = res.senses.find(i => i.id === orig.id);
        if (cand && meaningSupportFor(cand) && exampleForLearning(cand)) return [{ original: orig, candidate: cand, selected: true }];
        expErrors.set(orig.id, res.explanationFailures?.find(i => i.id === orig.id)?.message || 'The explanation was incomplete. Try this meaning again.');
        return [];
      });
      const failed = originals.length - expReview.length;
      expStatus = originals.length > 1 ? `${expReview.length} explanations ready.${failed ? ` ${failed} could not be completed; the reason appears with each word.` : ''}` : '';
    } catch (err) { if (!ctrl.signal.aborted) originals.forEach(w => expErrors.set(w.id, err.message || 'Could not load the explanation. Try again.')); }
    finally { if (expAbort === ctrl && owned() && q('#library-heading')) { explaining = false; render(); q('[data-explanation-preview]')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }); } }
  }

  async function startImageReview() {
    if (prepImages || explaining) return;
    const originals = selectedWords().map(w => ({ ...w })); if (!originals.length) return;
    const startMonth = month; reviewOriginals = new Map(originals.map(w => [w.id, w])); prepImages = true; editId = null; imgReqId += 1; render();
    try {
      const all = driveSync.getWords();
      const prepared = await prepareImageScenes(originals.map(w => ({ ...w, otherDefinitions: [...new Set([...(w.otherDefinitions || []), ...peerDefs(all, w)])] })));
      for (const w of prepared) { const latest = findWord(w.id); if (latest && w.imageScenes && imageSenseFingerprint(latest) === imageSenseFingerprint(w)) driveSync.updateWord(w.id, { imageScenes: w.imageScenes }); }
      const filled = await attachImagesSequentially(prepared.filter(w => !w.imageUrl), findRelevantImages, { excludeUrls: imageUrlsForWords(driveSync.getWords()) });
      if (!owned() || !q('#library-heading') || startMonth !== month) return;
      const byId = new Map(filled.map(w => [w.id, w])); reviewWords = prepared.map(w => byId.get(w.id) || w);
    } catch (err) { expStatus = err.message || 'Image suggestions are unavailable.'; }
    finally { if (owned() && q('#library-heading')) { prepImages = false; render(); } }
  }

  const emptyHtml = () => driveSync.getWordsByMonthYear(month).length
    ? '<div class="useful-empty-state compact"><h2>No matching words</h2><p>Try another search or progress filter.</p></div>'
    : '<div class="useful-empty-state compact"><h2>Start your monthly vocabulary</h2><p>Add a word with its meaning and a modern example.</p><button class="btn-green-solid" data-add-first-word>Add your first word</button></div>';

  function bindCardEvents() {
    on(container, '[data-add-first-word]', 'click', () => document.getElementById('btn-header-quick-add')?.click());
    onAll(container, '[data-speak]', 'click', b => speakWord(b.dataset.speak, 'en-US', 0.9, b.dataset.audioUrl));
    onAll(container, '[data-edit-word]', 'click', b => { beginEditing(b.dataset.editWord); q('#library-edit-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    onAll(container, '[data-delete-word]', 'click', b => { deleteId = b.dataset.deleteWord; render(); });
    onAll(container, '[data-explain-meaning]', 'click', b => { const w = findWord(b.dataset.explainMeaning); if (w) requestExplanations([w]); });
    onAll(container, '[data-dismiss-explanation]', 'click', () => { expReview = []; render(); });
    onAll(container, '[data-use-explanation]', 'click', b => {
      const draft = expReview.find(i => i.original.id === b.dataset.useExplanation); if (!draft) return;
      const { applied } = applyReviewedExplanations(driveSync, [{ ...draft, selected: true }]);
      expReview = []; expStatus = applied ? 'Meaning and example saved.' : 'This meaning changed while the guide was open. Open it again to use the latest wording.'; render();
    });
    onAll(container, '[data-explanation-question]', 'input', inp => expQuestions.set(inp.dataset.explanationQuestion, inp.value));
    onAll(container, '[data-refine-explanation]', 'click', b => {
      const w = findWord(b.dataset.refineExplanation), question = expQuestions.get(w?.id)?.trim();
      if (!question) { expErrors.set(w?.id, 'Describe the part that is confusing, then ask your question.'); return render(); }
      const prev = expReview.find(i => i.original.id === w?.id)?.candidate;
      if (w) requestExplanations([w], false, question, prev ? { definition: prev.definition, example: prev.example, why: meaningSupportFor(prev)?.exampleExplanation || '' } : null);
    });
    onAll(container, '[data-merge-meanings]', 'click', async b => {
      try {
        b.disabled = true; const ids = b.dataset.mergeMeanings.split('|'), origs = driveSync.getWords().filter(w => ids.includes(w.id));
        driveSync.mergeWordMeanings(ids);
        for (let i = 0; i < origs.length; i++) for (let j = i + 1; j < origs.length; j++) for (const a of originalSenses(origs[i])) for (const c of originalSenses(origs[j])) await recordMeaningJudgment(origs[i].word, a, c, true, { correctionAction: 'merge', surface: 'library' });
        expStatus = 'Duplicate meanings merged. Their review counts and recall history were kept.'; render();
      } catch (err) { expStatus = err.message; render(); }
    });
    on(container, '[data-cancel-delete]', 'click', () => { deleteId = null; render(); });
    on(container, '[data-confirm-delete]', 'click', e => { driveSync.deleteWord(e.currentTarget.dataset.confirmDelete); deleteId = null; render(); });
  }

  function renderResults() {
    const words = selectedWords(), groups = groupWordCards(words), grid = q('.library-grid');
    if (q('.library-result-count')) q('.library-result-count').textContent = `${plural(groups.length, 'word')} · ${plural(words.length, 'meaning')}`;
    if (!grid) return;
    grid.innerHTML = groups.length ? groups.map(wordCard).join('') : emptyHtml();
    bindCardEvents(); animateDisclosures(container);
  }

  function renderEditorHtml(editing) {
    const concepts = [...new Set([customConcept, ...scenes].filter(Boolean))], curUrl = removeImg ? '' : safeImageUrl(selImg?.url || editing.imageUrl);
    return `<form class="spec-card library-editor" id="library-edit-form"><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-pen"></i> Edit vocabulary</div><button type="button" class="status-pill offline" id="cancel-library-edit">Cancel</button></div><div class="editor-grid"><label>Word<input name="word" required value="${escapeHtml(editing.word)}"></label><label>Phonetic<input name="phonetic" value="${escapeHtml(editing.phonetic || '')}"></label><label>Part of speech<input name="partOfSpeech" value="${escapeHtml(editing.partOfSpeech || '')}"></label><label class="wide">Meaning in plain English<textarea name="definition" required>${escapeHtml(editing.definition)}</textarea></label><label class="wide">When to use it (optional)<input name="usageNote" value="${escapeHtml(editing.usageNote || '')}" placeholder="A useful situation or grammar pattern"></label>${isUkrainianTranslationEnabled() ? `<label class="wide">Ukrainian translation<input name="translation" lang="uk" value="${escapeHtml(editing.translation || '')}"></label>` : ''}<label class="wide">Example (optional)<textarea name="example">${escapeHtml(exampleForLearning(editing))}</textarea></label></div><section class="library-image-chooser" aria-labelledby="library-image-heading"><div class="image-chooser-heading"><div><strong id="library-image-heading">Image</strong></div><button type="button" class="image-text-action" id="refresh-library-images"><i class="fa-solid fa-rotate"></i> More options</button></div><details class="image-search-options" data-motion open><summary>Search or upload <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary><div class="disclosure-body"><div class="custom-image-source"><label for="custom-image-url">Custom image link</label><div><input id="custom-image-url" type="url" inputmode="url" placeholder="https://example.com/image.jpg"><button type="button" class="status-pill connected" id="use-custom-image-url">Use link</button></div><label class="custom-image-upload"><i class="fa-solid fa-upload"></i> Choose image file<input id="custom-image-file" type="file" accept="image/jpeg,image/png,image/webp"></label>${curUrl ? '<button type="button" class="status-pill offline" id="remove-library-image"><i class="fa-solid fa-trash"></i> Remove image</button>' : ''}</div><div class="image-concept-picker"><span>Search prompts for this meaning:</span><div class="custom-image-concept-controls"><input id="custom-image-concept-input" maxlength="160" value="${escapeHtml(customConcept)}" placeholder="Describe the scene you want, e.g. a conductor slowing an orchestra" aria-label="Custom visual interpretation"><button type="button" class="status-pill connected" id="use-custom-image-concept">Use custom concept</button>${customConcept ? '<button type="button" class="status-pill offline" id="clear-custom-image-concept">Remove custom</button>' : ''}</div>${concepts.length ? `<div><button type="button" class="${!activeConcept ? 'active' : ''}" data-image-concept="">All search prompts</button>${concepts.map(c => `<button type="button" class="${activeConcept === c ? 'active' : ''}" data-image-concept="${escapeHtml(c)}">${escapeHtml(c)}${customConcept === c ? ' · custom' : ''}</button>`).join('')}</div>` : ''}<small>Suggestions combine every search prompt. Choose one to narrow the search, or describe your own. “More options” loads the next page.</small>${activeConcept ? `<small class="active-image-search-state">Searching: “${escapeHtml(activeConcept)}” · page ${imgPage}</small>` : ''}</div></div></details>${curUrl ? `<div class="selected-image-preview"><img src="${escapeHtml(curUrl)}" alt="Selected visual cue for ${escapeHtml(editing.word)}"><div><strong>${selImg ? 'New image selected' : 'Current saved image'}</strong><span>${escapeHtml(selImg?.title || editing.imageAttribution || 'Saved visual cue')}</span><button type="button" class="image-text-action" id="image-wrong"><i class="fa-solid fa-eye-slash" aria-hidden="true"></i>Hide this photo</button></div></div>` : ''}${imgLoading ? `<div class="image-suggestion-loading"><i class="fa-solid fa-images"></i><span>Searching ${activeConcept ? `for “${escapeHtml(activeConcept)}”` : 'all search prompts'} · page ${imgPage}…</span></div>` : imgCands.length ? `<div class="image-results-heading"><strong>${activeConcept ? `Results for “${escapeHtml(activeConcept)}”` : 'Results from all search prompts'}</strong><span>${imgCands.length} images · page ${imgPage}</span></div><div class="image-candidate-grid library-image-grid">${imgCands.map((img, i) => `<button type="button" class="${selImg?.url === img.url ? 'selected' : ''}" data-library-image="${i}" aria-pressed="${selImg?.url === img.url}"><img src="${escapeHtml(safeImageUrl(img.thumbnailUrl) || safeImageUrl(img.url))}" alt="${escapeHtml(img.title)}" loading="lazy" decoding="async"><span>${renderImageUncertaintyBadge(img)}${escapeHtml(img.title)}</span><small>${escapeHtml(img.source || 'Public image')}</small></button>`).join('')}</div>` : `<p class="image-picker-message">${escapeHtml(imgError || 'Suggestions will appear here.')}</p>`}<p class="image-license-note">${imgCands.some(i => i.source === 'Pexels') ? '<a href="https://www.pexels.com" target="_blank" rel="noopener noreferrer">Photos provided by Pexels</a>. ' : ''}</p></section><div class="inline-actions"><button class="btn-green-solid" type="submit">Save changes</button></div><p class="form-message" id="library-edit-message" role="status"></p></form>`;
  }

  function render() {
    dupImgs = reusedImageUrls(driveSync.getWords());
    const archives = driveSync.getMonthlyArchives(), monthWords = driveSync.getWordsByMonthYear(month), words = selectedWords(), groups = groupWordCards(words);
    const savedEd = editId ? findWord(editId) : null, editing = savedEd ? { ...savedEd, ...editDraft } : null;
    reviewCtrl?.destroy(); reviewCtrl = null;
    container.innerHTML = `<section class="full-view-stack library-view" aria-labelledby="library-heading">
      <div class="content-title-row"><div><span class="eyebrow">English vocabulary</span><h1 id="library-heading">Library</h1></div><div class="inline-actions"><details class="library-tools" data-motion><summary><i class="fa-solid fa-sliders" aria-hidden="true"></i> Tools <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary><div class="disclosure-body"><button class="status-pill offline" id="library-improve-explanations" ${explaining || prepImages || !monthWords.length ? 'disabled' : ''}><i class="fa-solid fa-lightbulb" aria-hidden="true"></i> Improve explanations</button><button class="status-pill offline" id="library-review-images" ${explaining || prepImages || !monthWords.length ? 'disabled' : ''}><i class="fa-solid fa-images" aria-hidden="true"></i> Review images</button></div></details><button class="btn-green-solid" id="library-add-word"><i class="fa-solid fa-plus"></i> Add word</button></div></div>
      ${expStatus ? `<p class="form-message" role="status" aria-live="polite">${escapeHtml(expStatus)}</p>` : ''}${explaining ? '<button class="status-pill offline" id="cancel-generating-explanations">Cancel explanation request</button>' : ''}${expReview.length > 1 ? renderExplanationReview(expReview) : ''}${prepImages ? '<p role="status">Preparing scenes for each meaning and image suggestions…</p>' : ''}${reviewWords ? '<div class="spec-card" id="library-image-review"></div>' : ''}
      <div class="spec-card" ${archives.length ? '' : 'hidden'}><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-calendar-days"></i> Monthly vocabulary</div></div><div class="archive-tabs">${archives.map(a => `<button class="status-pill ${a.monthYear === month ? 'connected' : 'offline'}" data-month="${escapeHtml(a.monthYear)}"><strong>${escapeHtml(a.monthYear)}</strong><span>${plural(a.wordCount, 'word')} · ${plural(a.count, 'meaning')}</span></button>`).join('')}</div></div>
      ${editing ? renderEditorHtml(editing) : ''}
      <div class="spec-card"><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-book-open"></i> ${escapeHtml(month)} <span class="library-result-count">${plural(groups.length, 'word')} · ${plural(words.length, 'meaning')}</span></div><button class="btn-green-solid" id="export-library"><i class="fa-solid fa-download"></i> Export</button></div><div class="library-toolbar" ${monthWords.length ? '' : 'hidden'}><label class="search-field"><i class="fa-solid fa-magnifying-glass"></i><input id="library-search" aria-label="Search vocabulary" value="${escapeHtml(query)}" placeholder="Search words, definitions or translations"></label><select id="library-filter" aria-label="Filter vocabulary"><option value="all">All progress</option><option value="due">Due now</option><option value="learning">Learning</option><option value="mastered">Mastered</option></select><select id="library-sort" aria-label="Sort vocabulary"><option value="recent">Newest first</option><option value="alpha">A to Z</option><option value="due">Next review</option></select></div><div class="library-grid">${groups.length ? groups.map(wordCard).join('') : emptyHtml()}</div></div></section>`;

    animateDisclosures(container);
    on(container, '#library-improve-explanations', 'click', () => requestExplanations(selectedWords().filter(w => needsLearnerExplanation(w) || !exampleForLearning(w))));
    on(container, '#library-review-images', 'click', startImageReview);
    on(container, '#cancel-generating-explanations', 'click', () => { expAbort?.abort(); explaining = false; expStatus = 'The current meanings have been kept.'; render(); });
    onAll(container, '[data-approve-explanation]', 'change', inp => { expReview[Number(inp.dataset.approveExplanation)].selected = inp.checked; });
    on(container, '#cancel-explanation-review', 'click', () => { expReview = []; render(); });
    on(container, '#apply-explanation-review', 'click', () => { try { const { applied, skipped } = applyReviewedExplanations(driveSync, expReview); expReview = []; expStatus = `${plural(applied, 'explanation')} updated.${skipped ? ` ${skipped} changed during review and were kept.` : ''}`; render(); } catch (err) { q('#explanation-review-status').textContent = err.message; } });
    if (reviewWords) reviewCtrl = mountImageReview(q('#library-image-review'), reviewWords, {
      originalWords: reviewWords.map(w => reviewOriginals.get(w.id) || w), excludeUrls: imageUrlsForWords(driveSync.getWords().filter(w => !reviewWords.some(i => i.id === w.id))), onCancel: () => { reviewWords = null; render(); },
      onApply(reviewed, { feedback = [] } = {}) {
        let skipped = 0; const appliedIds = [];
        for (const w of reviewed) {
          const latest = findWord(w.id), orig = reviewOriginals.get(w.id);
          if (!latest || !orig || imageSenseFingerprint(latest) !== imageSenseFingerprint(w) || IMG_KEYS.some(k => (latest[k] || '') !== (orig[k] || ''))) { skipped += 1; continue; }
          driveSync.updateWord(w.id, reviewedImagePatch(latest, w, feedback)); appliedIds.push(w.id);
        }
        reviewWords = null; expStatus = `Image review saved.${skipped ? ` ${skipped} changed meanings were kept.` : ''}`; render(); return { appliedIds };
      }
    });
    q('#library-filter').value = filter; q('#library-sort').value = sort;
    on(container, '#library-add-word', 'click', () => document.getElementById('btn-header-quick-add')?.click());
    onAll(container, '[data-month]', 'click', b => { month = b.dataset.month; driveSync.setActiveNotebook(`${month} Vocabulary`); const l = document.getElementById('active-month-label'); if (l) l.textContent = month; editId = deleteId = selImg = null; render(); });
    on(container, '#library-search', 'input', e => { query = e.currentTarget.value; renderResults(); });
    on(container, '#library-filter', 'change', e => { filter = e.target.value; render(); });
    on(container, '#library-sort', 'change', e => { sort = e.target.value; render(); });
    bindCardEvents();
    on(container, '#cancel-library-edit', 'click', () => { editId = selImg = null; render(); });
    on(container, '#refresh-library-images', 'click', () => loadImages(editId, true));
    const setEditMsg = msg => { if (owned() && editId === editing?.id && q('#library-edit-message')) q('#library-edit-message').textContent = msg; };
    on(container, '#use-custom-image-url', 'click', () => {
      const url = safeImageSourceUrl(String(q('#custom-image-url')?.value || '').trim());
      if (!url) return setEditMsg('Enter a valid https:// image link without a username or password.');
      selImg = { url, sourceUrl: url, title: 'Custom image link', attribution: 'Custom image link', license: '', imageKind: 'external' }; imgQuery = 'custom image link'; removeImg = false; render();
    });
    on(container, '#custom-image-file', 'change', async e => {
      const file = e.currentTarget.files?.[0]; if (!file) return;
      const wordId = editId, reqId = ++imgReqId; setEditMsg('Optimizing image for offline storage and Drive backup…');
      try {
        const url = await imageFileToDataUrl(file);
        if (!owned() || !q('#library-edit-form') || editId !== wordId || imgReqId !== reqId) return;
        selImg = { url, sourceUrl: '', title: file.name, attribution: `Uploaded file: ${file.name}`, license: '', imageKind: 'upload' }; imgQuery = 'uploaded image'; removeImg = false; render();
      } catch (err) { setEditMsg(err.message); }
    });
    on(container, '#remove-library-image', 'click', () => { selImg = null; removeImg = true; render(); });
    onAll(container, '[data-image-concept]', 'click', b => { activeConcept = b.dataset.imageConcept; imgPage = 1; loadImages(editId); });
    const applyConcept = () => { customConcept = String(q('#custom-image-concept-input')?.value || '').trim().slice(0, 160); if (!customConcept) return; activeConcept = customConcept; imgPage = 1; loadImages(editId); };
    on(container, '#use-custom-image-concept', 'click', applyConcept);
    on(container, '#custom-image-concept-input', 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); applyConcept(); } });
    on(container, '#clear-custom-image-concept', 'click', () => { if (activeConcept === customConcept) activeConcept = ''; customConcept = ''; imgPage = 1; loadImages(editId); });
    onAll(container, '[data-library-image]', 'click', b => {
      const remember = (img, data) => {
        if (!img?.complete || !img.naturalWidth || !data) return;
        const r = img.getBoundingClientRect(), vis = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
        if (r.width * r.height > 0 && vis / (r.width * r.height) >= .5) viewedImgs.set(data.url, data);
      };
      container.querySelectorAll('[data-library-image]').forEach(opt => remember(opt.querySelector('img'), imgCands[Number(opt.dataset.libraryImage)]));
      if (!selImg && editing.imageUrl) remember(q('.selected-image-preview img'), { url: editing.imageUrl, sourceUrl: editing.imageSourceUrl, searchQuery: editing.imageSearchQuery, ...(editing.imageMl ? { ml: editing.imageMl } : {}) });
      selImg = imgCands[Number(b.dataset.libraryImage)] || null; imgQuery = selImg?.searchQuery || imgQuery; removeImg = false; render();
    });
    on(container, '#image-wrong', 'click', () => {
      const img = selImg || (!removeImg && editing?.imageUrl ? { url: editing.imageUrl, sourceUrl: editing.imageSourceUrl, searchQuery: editing.imageSearchQuery, title: editing.imageAttribution } : null), latest = findWord(editId);
      if (!img) return;
      if (!latest || imageSenseFingerprint({ ...editing, ...editDraft }) !== imageSenseFingerprint(latest)) { q('#library-edit-message').textContent = 'Save the intended meaning before hiding this photo.'; return; }
      driveSync.updateWord(editId, { imageFeedback: updateImageFeedback(latest, 'wrong', img, activeConcept), ...(!selImg ? { ...clearImageSelectionPatch(), imageKind: '' } : {}) });
      imgReqId += 1; imgLoading = false; imgPool = remainingImageCandidates(imgPool, img); imgCands = remainingImageCandidates(imgCands, img);
      viewedImgs = new Map(remainingImageCandidates([...viewedImgs.values()], img).map(i => [i.url, i]));
      void recordImagePreference(latest, 'wrong', img).catch(() => {}); selImg = null; render(); if (!imgCands.length) loadImages(editId);
    });
    on(container, '#library-edit-form', 'input', e => {
      const n = e.target.name;
      if (['word', 'phonetic', 'partOfSpeech', 'definition', 'usageNote', 'translation', 'example'].includes(n)) editDraft[n] = e.target.value;
      if (['word', 'partOfSpeech', 'definition'].includes(n)) {
        if (n === 'definition') Object.assign(editDraft, { sourceDefinition: e.target.value, sourceFingerprint: '', explanationSource: 'manual' });
        Object.assign(editDraft, { imageScenes: undefined, imageFeedback: undefined, imageRejectedUrls: [] });
        viewedImgs.clear(); activeConcept = customConcept = imgQuery = ''; scenes = []; imgCands = []; selImg = null; imgPage = 1; imgReqId += 1; imgLoading = false;
        if (q('#refresh-library-images')) q('#refresh-library-images').disabled = false;
        if (q('.library-image-grid')) q('.library-image-grid').innerHTML = '';
      }
    });
    on(container, '#library-edit-form', 'submit', e => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.currentTarget));
      if (isUkrainianTranslationEnabled() && Object.hasOwn(data, 'translation')) data.translationLanguage = 'uk';
      const [checked] = sanitizeExistingExamples(data.word || editing.word, [{ ...editing, ...data }]);
      Object.assign(data, { example: checked.example, exampleSourceUrl: checked.exampleSourceUrl || '', exampleAttribution: checked.exampleAttribution || '', exampleLicense: checked.exampleLicense || '', imageCustomConcept: customConcept });
      if (selImg) Object.assign(data, imageSelectionPatch({ ...selImg, searchQuery: imgQuery }), { imageKind: selImg.imageKind || 'external', imageGeneratedModel: selImg.generatedModel || '', imageGeneratedAt: selImg.generatedAt || '', imageGeneratedPrompt: selImg.generatedPrompt || '', ...(selImg.ml ? { imageMl: selImg.ml } : {}) });
      if (removeImg) Object.assign(data, clearImageSelectionPatch(), { imageKind: '', imageGeneratedModel: '', imageGeneratedAt: '', imageGeneratedPrompt: '', imageMl: undefined });
      try {
        const latest = findWord(editId) || savedEd;
        if (data.definition !== latest.definition) Object.assign(data, { sourceDefinition: data.definition, sourceFingerprint: '', explanationSource: 'manual' });
        const labels = selImg && !removeImg ? imageChoiceLabels({ ...latest, ...data }, selImg, [...viewedImgs.values()]) : [], fbWord = { ...latest, ...data };
        for (const l of labels) if (l.action === 'good' || l.action === 'wrong') fbWord.imageFeedback = updateImageFeedback(fbWord, l.action, l.image);
        if (labels.length) data.imageFeedback = fbWord.imageFeedback;
        driveSync.updateWord(editId, data);
        for (const l of labels) void recordImagePreference(l.word, l.action, l.image, { preferredImage: l.preferredImage, decisionId: l.decisionId, feedbackReason: l.feedbackReason }).catch(() => {});
        editId = selImg = null; removeImg = false; render();
      } catch (err) { q('#library-edit-message').textContent = err.message; }
    });
    on(container, '#export-library', 'click', () => downloadFile(`${safeDownloadName(month)}_Vocabulary.txt`, driveSync.exportDictionaryText(`${month} Vocabulary`)));
  }
  viewOwner.refreshBackup = () => {
    if (owned() && !editId && !deleteId && !reviewWords && !explaining && !expReview.length && !prepImages
        && !container.contains(document.activeElement) && !q('details[open]')) render();
  };
  render();
}
