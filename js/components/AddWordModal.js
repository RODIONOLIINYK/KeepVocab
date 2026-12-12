import { updateAnimatedLayout } from '../utils/animatedLayout.js';
import { el } from '../utils/html.js';
import { createImageScoringSession } from '../services/imagePixels.js';
import { driveSync } from '../services/driveSync.js?v=18908';
import { fetchWordEntry, wordEntryToWord, prepareWordsForLibrary, prepareBulkLearnerExplanations } from '../services/wordEntry.js?v=18908';
import { BULK_LOOKUP_DELAY_MS, MAX_BULK_WORDS, parseBulkWordList, lookupBulkWords, retryMissingBulkWords, bulkResultToWord, dedupeBulkResults } from '../services/bulkWords.js?v=18908';
import { mountImageReview } from './ImageReview.js?v=18908';
import { getTranslationLanguage, isUkrainianTranslationEnabled } from '../services/translationSettings.js?v=18908';
import { definitionForLearning, exampleForLearning, entrySensesForMode, originalSenses } from '../services/learningDefinitions.js?v=18908';
import { consolidateEntrySenses, recordMeaningJudgment } from '../services/localSenseGrouping.js?v=18908';
import { recordImagePreference, warmImageLearning } from '../services/imageLearning.js?v=18908';
import { mountMeaningPairReview } from './MeaningPairReview.js';

const meaningMemberKeys = sense => originalSenses(sense).map(s => s.id || `${s.partOfSpeech}:${s.sourceDefinition || s.definition}`);
const EDIT_KEYS = ['definition', 'partOfSpeech', 'usageNote', 'translation', 'translationLanguage', 'example', 'phonetic', 'explanationSource', 'sourceFingerprint'];

export function remapMeaningDrafts(previous, senses) {
  const toSet = s => new Set(meaningMemberKeys(s)), old = previous.drafts.map(draft => ({ draft, members: toSet(draft) }));
  const selectedMembers = previous.selectedMembers || new Set(old.filter(i => previous.selected.has(i.draft.id)).flatMap(i => [...i.members]));
  const focused = old.find(i => i.draft.id === previous.focused)?.members || new Set(), selected = new Set(); let focusedId = null;
  const drafts = senses.map(sense => {
    const ids = toSet(sense), matches = old.filter(i => [...i.members].every(id => ids.has(id)));
    const source = matches.find(i => i.draft.id === previous.focused) || matches.find(i => previous.selected.has(i.draft.id)) || matches[0];
    const edits = source ? Object.fromEntries(EDIT_KEYS.filter(k => source.draft[k] !== undefined && (!previous.baseline || source.draft[k] !== previous.baseline.get(source.draft.id)?.[k])).map(k => [k, source.draft[k]])) : {};
    if ([...ids].some(id => selectedMembers.has(id))) selected.add(sense.id);
    if (!focusedId && [...ids].some(id => focused.has(id))) focusedId = sense.id;
    return { ...sense, ...edits };
  });
  if (!selected.size && drafts.length) selected.add(drafts[0].id);
  return { drafts: new Map(drafts.map(s => [s.id, s])), selected, focused: selected.has(focusedId) ? focusedId : [...selected][0] || null };
}

export function consolidationStatusMessages(data) {
  const raw = data?.consolidationWarning == null ? '' : String(data.consolidationWarning).trim();
  const warning = raw ? (/meaning grouping|unavailable/i.test(raw) ? raw : `Automatic meaning grouping warning: ${raw}`) : '';
  return { warning, diagnostics: '', summary: '', lines: warning ? [warning] : [] };
}

const ADD_WORD_MARKUP = `<div class="modal-backdrop" id="add-word-modal"><div class="modal-box sense-modal-box" role="dialog" aria-modal="true" aria-labelledby="add-word-title">
  <div class="sense-modal-header" style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px"><h2 id="add-word-title" style="font-family:'Outfit',sans-serif;font-size:1.4rem;font-weight:800"><span class="add-word-title-default"><i class="fa-solid fa-circle-plus" style="color:var(--primary-green)"></i> Add Word to Library</span><span class="add-word-title-images" hidden></span></h2><button type="button" class="status-pill offline" id="btn-close-add-modal" aria-label="Close add word"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>
  <div class="add-mode-tabs" role="tablist" aria-label="Add vocabulary mode"><button type="button" class="active" id="single-add-tab" role="tab" aria-selected="true" aria-controls="single-add-panel"><i class="fa-solid fa-font"></i> One word</button><button type="button" id="bulk-add-tab" role="tab" aria-selected="false" aria-controls="bulk-add-panel"><i class="fa-solid fa-list"></i> Word list</button></div>
  <div id="single-add-panel" role="tabpanel" aria-labelledby="single-add-tab"><div style="display:flex;flex-direction:column;gap:12px">
    <form class="quick-add-row" id="add-word-lookup-form" style="display:flex;gap:10px"><input type="text" id="add-word-input" aria-label="English word or phrase" placeholder="Type a word, then press Enter" enterkeyhint="search" autocomplete="off" autocapitalize="none" style="flex:1;padding:12px;border-radius:10px;border:1px solid var(--border-card);font-size:.95rem"><button type="submit" class="btn-green-solid" id="btn-auto-fetch-word" style="padding:10px 16px"><i class="fa-solid fa-wand-magic-sparkles"></i> Find meanings</button></form>
    <div id="add-word-preview" class="sense-picker-preview" style="display:none"><div class="sense-picker-heading"><div><strong id="prev-w-title">Serendipity</strong><span id="prev-w-phonetic">/ˌser.ənˈdɪp.ə.ti/</span></div><div class="sense-mode-toolbar"><span id="sense-count-label">Choose a meaning</span><div id="add-word-meaning-modes" class="meaning-mode-switch" role="group" aria-label="Definition mode" hidden><button type="button" data-meaning-mode="grouped" aria-pressed="true">Grouped</button><button type="button" data-meaning-mode="raw" aria-pressed="false">Raw</button></div></div></div><div id="add-word-consolidation-notes" class="consolidation-notes" hidden></div><div id="add-word-sense-list" class="sense-option-list" role="group" aria-label="Dictionary meanings"></div><div id="add-word-meaning-review"></div><button type="button" id="add-word-toggle-senses" class="text-action" aria-expanded="false" aria-controls="add-word-sense-list" hidden>Show all meanings</button></div>
    <div id="add-word-editor" class="sense-editor"><div class="sense-editor-heading"><strong id="meaning-editor-title">Meaning to save</strong><span id="meaning-editor-subtitle">You can edit the focused meaning</span></div><div class="sense-editor-grid"><label>Part of speech<input id="add-word-pos" type="text" placeholder="noun, verb, adjective…" autocomplete="off"></label><label>Phonetic<input id="add-word-phonetic" type="text" placeholder="Optional pronunciation" autocomplete="off"></label><label class="wide">Meaning in plain English<textarea id="add-word-definition" lang="en" placeholder="Describe the exact intended meaning" required></textarea></label><label class="wide">When to use it (optional)<input id="add-word-usage-note" type="text" lang="en" placeholder="A useful situation, grammar pattern, or usage note"></label><label class="wide" id="add-word-translation-field" hidden>Ukrainian translation<textarea id="add-word-translation" lang="uk" placeholder="Added automatically when available; you can also enter it manually"></textarea></label><label class="wide">English example (optional)<textarea id="add-word-example" lang="en" placeholder="Use a dictionary example or add one later"></textarea></label></div><p id="add-word-form-status" class="form-message" role="status" aria-live="polite"></p></div>
  </div><div class="sense-modal-actions" style="display:flex;justify-content:flex-end;gap:10px;margin-top:20px"><button class="status-pill offline" id="btn-cancel-add-modal">Cancel</button><button class="btn-green-solid" id="btn-save-new-word">Save to Library</button></div></div>
  <div id="bulk-add-panel" class="bulk-add-panel" role="tabpanel" aria-labelledby="bulk-add-tab" hidden>
    <label for="bulk-word-input"><strong>Paste up to 100 words</strong><span>Use one word per line, or separate words with commas or semicolons.</span></label>
    <textarea id="bulk-word-input" rows="6" maxlength="10000" placeholder="resilient&#10;meticulous&#10;take into account"></textarea>
    <div class="bulk-add-toolbar"><span id="bulk-word-count">0 words</span><button type="button" class="btn-green-solid" id="prepare-bulk-words"><i class="fa-solid fa-wand-magic-sparkles"></i> Find meanings</button></div>
    <p class="sense-helper">Review the meanings, then save. Examples are optional. Image suggestions appear together so you can choose quickly or save without an image.</p>
    <div id="bulk-import-progress" class="bulk-import-progress" hidden><div class="bulk-progress-copy"><span><i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> <strong id="bulk-progress-phase">Finding meanings</strong></span><span id="bulk-progress-eta">Estimating time…</span></div><div class="bulk-progress-track" id="bulk-progress-track" role="progressbar" aria-label="Bulk import progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span id="bulk-progress-fill"></span></div><span id="bulk-progress-count">Processed 0 of 0 words</span></div>
    <div id="bulk-word-results" class="bulk-word-results" aria-live="polite"></div><p id="bulk-word-status" class="form-message" role="status" aria-live="polite"></p>
    <button type="button" class="text-action" id="skip-bulk-images" hidden>Save without waiting for images</button>
    <button type="button" class="bulk-retry-missing" id="retry-bulk-missing" hidden><i class="fa-solid fa-rotate-right"></i> Retry missing meanings</button>
    <div class="sense-modal-actions bulk-actions"><button type="button" class="status-pill offline" id="btn-cancel-bulk-add">Cancel</button><button type="button" class="btn-green-solid" id="btn-save-bulk-words" disabled><i class="fa-solid fa-bookmark"></i> Save word list</button></div>
  </div>
</div></div>`;

function mergedDefinitionList(sense) {
  const m = originalSenses(sense); if (m.length < 2) return null;
  return el('span', { className: 'merged-definition-list' }, el('span', { className: 'merged-definition-heading', text: `All ${m.length} merged definitions` }), el('span', { role: 'list' }, ...m.map((s, i) => el('span', { role: 'listitem', text: `${i + 1}. ${s.sourceDefinition || s.definition}` }))));
}

function showUnmergeReview(button, senses, { onConfirm }) {
  const parent = button.parentNode, panel = parent.querySelector('.unmerge-review') || parent.appendChild(el('div', { className: 'unmerge-review' }));
  panel.hidden = false; panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', 'Review meanings to unmerge'); button.disabled = true;
  const status = el('p', { role: 'status' }), close = () => { panel.hidden = true; panel.replaceChildren(); button.disabled = false; };
  const cancel = el('button', { type: 'button', className: 'status-pill offline', text: 'Keep merged', onClick: () => { close(); button.focus(); } });
  const confirm = el('button', { type: 'button', className: 'status-pill offline', text: 'Unmerge these meanings', onClick: async () => { confirm.disabled = cancel.disabled = true; try { await onConfirm(); close(); } catch (err) { status.textContent = err?.message || 'Could not unmerge these meanings.'; confirm.disabled = cancel.disabled = false; } } });
  panel.replaceChildren(el('p', { text: `Split into ${senses.length} separate meanings?` }), el('ol', {}, ...senses.map(s => el('li', { text: s.sourceDefinition || s.definition || '' }))), confirm, cancel, status);
  confirm.focus();
}

export function setupAddWordModal({ onSaved = () => {}, onClose = () => {}, showToast } = {}) {
  document.body.insertAdjacentHTML('beforeend', ADD_WORD_MARKUP);
  const $ = id => document.getElementById(id), modal = $('add-word-modal'), input = $('add-word-input'), preview = $('add-word-preview');
  const notesEl = $('add-word-consolidation-notes'), senseList = $('add-word-sense-list'), toggleSenses = $('add-word-toggle-senses');
  const btnFetch = $('btn-auto-fetch-word'), btnSave = $('btn-save-new-word'), formStatus = $('add-word-form-status');
  const singlePanel = $('single-add-panel'), bulkPanel = $('bulk-add-panel'), bulkInput = $('bulk-word-input'), bulkPrepare = $('prepare-bulk-words');
  const bulkResultsList = $('bulk-word-results'), bulkStatus = $('bulk-word-status'), bulkSave = $('btn-save-bulk-words'), bulkRetry = $('retry-bulk-missing'), bulkSkip = $('skip-bulk-images');
  const imageReviewRoot = modal.querySelector('.modal-box').appendChild(el('div', { hidden: true }));
  const fieldIds = ['add-word-pos', 'add-word-phonetic', 'add-word-definition', 'add-word-usage-note', 'add-word-translation', 'add-word-example'];

  let currentFetchedData = null, meaningPairReview = null, meaningReviewSession = { records: [] };
  let activeCourseId = driveSync.getActiveCourseId(), activeLang = getTranslationLanguage(), generation = 0;
  let imageReviewController = null, cancelImageReview = null, bulkImageController = null, pendingImageFeedback = [], imageScoringSession = null, entrySession = null;
  let senseDrafts = new Map(), selectedSenseIds = new Set(), focusedSenseId = null, showAllSenses = false, meaningMode = 'grouped';
  let meaningLookupController = null, grouping = false, choseRawMeaning = false, groupedSelectionMembers = new Set(), draftBaseline = new Map(), modeStates = new Map(), bulkResults = [];

  showToast ||= message => { (bulkPanel.hidden ? formStatus : bulkStatus).textContent = message; };
  const saveImageFeedback = () => { const items = pendingImageFeedback; pendingImageFeedback = []; for (const l of items) void Promise.resolve().then(() => recordImagePreference(l.word, l.action, l.image, { preferredImage: l.preferredImage, decisionId: l.decisionId, feedbackReason: l.feedbackReason })).catch(() => {}); };
  const getEntrySession = () => entrySession || (() => {
    const ctrl = new AbortController(), data = new Map(), imageSearchCache = new Map();
    return (entrySession = { options: { signal: ctrl.signal, entryCacheStorage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => { if (!ctrl.signal.aborted) data.set(k, v); } }, imageSearchCache }, close() { ctrl.abort(); data.clear(); imageSearchCache.clear(); } });
  })();
  const beginOperation = () => {
    const revision = generation, courseId = activeCourseId, translationLanguage = activeLang, sessionOptions = getEntrySession().options;
    return {
      courseId, translationLanguage, sessionOptions,
      isCurrent: () => revision === generation && courseId === driveSync.getActiveCourseId() && translationLanguage === getTranslationLanguage(),
      lookup: (term, opts = {}) => fetchWordEntry(term, courseId, { ...sessionOptions, ...opts, translationLanguage, signal: opts.signal ? AbortSignal.any([sessionOptions.signal, opts.signal]) : sessionOptions.signal })
    };
  };

  const fitViewport = () => { const vp = window.visualViewport; if (!vp || !modal.classList.contains('active')) return; modal.style.setProperty('--add-word-viewport-height', `${vp.height}px`); modal.style.setProperty('--add-word-viewport-top', `${vp.offsetTop}px`); };
  window.visualViewport?.addEventListener('resize', fitViewport); window.visualViewport?.addEventListener('scroll', fitViewport);

  const updateBulkProgress = ({ completed, total, phase, startedAt, finished = false }) => {
    const safeTotal = Math.max(1, Number(total) || 1), safeDone = Math.max(0, Math.min(safeTotal, Number(completed) || 0)), pct = Math.round((safeDone / safeTotal) * 100);
    $('bulk-import-progress').hidden = false; $('bulk-progress-phase').textContent = phase;
    $('bulk-progress-count').textContent = `Processed ${safeDone} of ${total} word${total === 1 ? '' : 's'} · ${pct}%`;
    $('bulk-progress-fill').style.width = `${pct}%`; $('bulk-progress-track').setAttribute('aria-valuenow', String(pct));
    $('bulk-progress-eta').textContent = (finished || safeDone >= safeTotal) ? 'Complete' : !safeDone ? 'Estimating time…'
      : (() => { const sec = Math.max(1, Math.ceil(((Date.now() - startedAt) / safeDone) * (safeTotal - safeDone) / 1000)); return sec < 60 ? `About ${sec} sec left` : `About ${Math.ceil(sec / 60)} min left`; })();
  };

  const resetAsyncControls = () => {
    meaningLookupController?.abort(); meaningLookupController = null; grouping = false; bulkImageController?.abort(); bulkImageController = null;
    bulkSkip.hidden = true; bulkSkip.disabled = false; bulkRetry.disabled = false; bulkRetry.hidden = true;
    btnFetch.disabled = btnSave.disabled = bulkPrepare.disabled = false; bulkSave.disabled = true;
    btnFetch.innerHTML = bulkPrepare.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Find meanings';
    btnSave.innerHTML = '<i class="fa-solid fa-bookmark"></i> Save meaning'; bulkSave.innerHTML = '<i class="fa-solid fa-bookmark"></i> Save word list';
    bulkRetry.innerHTML = '<i class="fa-solid fa-rotate-right"></i> Retry missing meanings';
    $('bulk-import-progress').hidden = true; $('bulk-progress-phase').textContent = 'Finding meanings'; $('bulk-progress-eta').textContent = 'Estimating time…';
    $('bulk-progress-count').textContent = 'Processed 0 of 0 words'; $('bulk-progress-fill').style.width = '0%'; $('bulk-progress-track').setAttribute('aria-valuenow', '0');
  };

  const openModal = () => {
    if (modal.classList.contains('active')) return;
    resetAsyncControls(); $('bulk-add-tab').hidden = false; input.placeholder = 'Enter an English word or phrase'; input.lang = bulkInput.lang = 'en';
    $('add-word-translation-field').hidden = !isUkrainianTranslationEnabled(); $('meaning-editor-subtitle').textContent = 'Type a custom meaning or find dictionary meanings above';
    modal.classList.add('active'); fitViewport(); void warmImageLearning().catch(() => {}); modal.querySelector('.sense-modal-box').scrollTop = 0;
    if (!window.matchMedia?.('(pointer: coarse)').matches) window.setTimeout(() => input.focus(), 0);
  };

  const setAddMode = (mode, focus = true) => {
    const bulk = mode === 'bulk', sTab = $('single-add-tab'), bTab = $('bulk-add-tab');
    sTab.classList.toggle('active', !bulk); bTab.classList.toggle('active', bulk);
    sTab.setAttribute('aria-selected', String(!bulk)); bTab.setAttribute('aria-selected', String(bulk));
    singlePanel.hidden = bulk; bulkPanel.hidden = !bulk; modal.querySelector('.sense-modal-box').scrollTop = 0;
    if (focus && !window.matchMedia?.('(pointer: coarse)').matches) window.setTimeout(() => (bulk ? bulkInput : input).focus(), 0);
  };

  const updateBulkSaveState = () => {
    const complete = bulkResults.length > 0 && bulkResults.every(r => r.status === 'ready' || Boolean(r.manualDefinition?.trim())), missing = bulkResults.filter(r => r.status !== 'ready').length;
    bulkSave.disabled = !complete; bulkSave.innerHTML = `<i class="fa-solid fa-bookmark"></i> Save ${bulkResults.length || ''} word${bulkResults.length === 1 ? '' : 's'}`;
    bulkRetry.hidden = missing === 0; bulkRetry.innerHTML = `<i class="fa-solid fa-rotate-right"></i> Retry ${missing || ''} missing meaning${missing === 1 ? '' : 's'}`;
  };

  const renderBulkResults = () => {
    bulkResultsList.innerHTML = ''; const ukOn = isUkrainianTranslationEnabled();
    bulkResults.forEach((result, index) => {
      const { warning } = consolidationStatusMessages(result.data, { single: false });
      const titleGroup = el('span', {}, el('strong', { text: result.data?.word || result.term }), result.data?.correctedFrom && el('small', { className: 'spelling-correction', text: `Corrected from ${result.data.correctedFrom}` }));
      const remove = el('button', { type: 'button', 'aria-label': `Remove ${result.term}`, html: '<i class="fa-solid fa-xmark"></i>', onClick: () => { bulkResults.splice(index, 1); renderBulkResults(); bulkStatus.textContent = `${bulkResults.length} word${bulkResults.length === 1 ? '' : 's'} ready to review.`; } });
      const row = el('article', { className: `bulk-word-row ${result.status}` }, el('div', { className: 'bulk-word-heading' }, titleGroup, remove), warning && el('p', { className: 'sense-helper consolidation-warning', role: 'alert', text: warning }));
      if (result.status === 'ready') {
        const senses = entrySensesForMode(result.data, result.meaningMode);
        if (result.data.meaningGroupingProvider) {
          row.append(el('div', { className: 'meaning-mode-switch', role: 'group', 'aria-label': `Definition mode for ${result.term}` }, ...['grouped', 'raw'].map(mode => el('button', {
            type: 'button', text: mode === 'raw' ? 'Raw' : 'Grouped', 'aria-pressed': String((result.meaningMode || 'grouped') === mode), disabled: mode === 'raw' && !entrySensesForMode(result.data, 'raw').length,
            onClick: () => { result.modeSelections ||= {}; result.modeSelections[result.meaningMode || 'grouped'] = result.selectedSenseIndex || 0; result.meaningMode = mode; result.selectedSenseIndex = result.modeSelections[mode] || 0; renderBulkResults(); }
          }))));
        }
        const select = el('select', { dataset: { bulkSense: String(index) } }, ...senses.map((s, si) => el('option', { value: String(si), text: `${s.partOfSpeech || 'word'} — ${(result.meaningMode === 'raw' ? s.definition : definitionForLearning({ ...s, word: result.data?.word || result.term })) || 'Definition unavailable'}${ukOn && s.translationLanguage === 'uk' && s.translation ? ` · ${s.translation}` : ''}` })));
        select.value = String(result.selectedSenseIndex || 0);
        const trans = el('input', { lang: 'uk', onInput: () => { const s = senses[Number(select.value) || 0]; s.translation = trans.value.trim(); s.translationLanguage = 'uk'; } });
        const syncTrans = () => { const s = senses[Number(select.value) || 0]; trans.value = s.translationLanguage === 'uk' ? s.translation || '' : ''; };
        syncTrans(); select.addEventListener('change', () => { result.selectedSenseIndex = Number(select.value); syncTrans(); renderBulkResults(); });
        row.append(el('label', { text: 'Meaning to import' }, select), el('label', { text: 'Ukrainian translation', hidden: !ukOn }, trans));
        if (result.meaningMode !== 'raw') { const merged = mergedDefinitionList(senses[Number(select.value) || 0]); if (merged) row.append(merged); }
      } else {
        const def = el('textarea', { rows: 2, dataset: { bulkManual: String(index) }, placeholder: `Definition of ${result.term}`, value: result.manualDefinition || '', onInput: () => { result.manualDefinition = def.value; updateBulkSaveState(); } });
        const trans = el('input', { lang: 'uk', value: result.manualTranslation || '', onInput: () => { result.manualTranslation = trans.value.trim(); } });
        row.append(el('p', { text: result.error || 'No dictionary meaning was found.' }), el('label', { text: 'Add the intended meaning manually' }, def), el('label', { text: 'Ukrainian translation (optional)', hidden: !ukOn }, trans));
      }
      const curSense = () => entrySensesForMode(result.data, result.meaningMode)[result.selectedSenseIndex || 0] || result.data;
      const exIn = el('textarea', { rows: 2, value: result.status === 'ready' ? exampleForLearning({ ...curSense(), word: result.data?.word || result.term }) : result.manualExample || '', placeholder: 'Dictionary examples are used when available; you can leave this blank.', onInput: () => { if (result.status === 'ready' && curSense()) curSense().example = exIn.value; else result.manualExample = exIn.value; } });
      row.append(el('details', { className: 'bulk-example-details' }, el('summary', { text: exIn.value ? 'Example (optional)' : 'Add an example (optional)' }), el('label', { text: 'English example (optional)' }, exIn)));
      bulkResultsList.appendChild(row);
    });
    updateBulkSaveState();
  };

  const clearSenseState = () => {
    meaningPairReview?.destroy(); meaningPairReview = null; meaningReviewSession = { records: [] };
    $('add-word-meaning-review')?.replaceChildren(); notesEl?.replaceChildren(); if (notesEl) notesEl.hidden = true;
    meaningMode = 'grouped'; modeStates = new Map(); senseDrafts = new Map(); draftBaseline = new Map();
    groupedSelectionMembers = new Set(); choseRawMeaning = false; selectedSenseIds = new Set(); focusedSenseId = null; showAllSenses = false;
    toggleSenses.hidden = true; toggleSenses.setAttribute('aria-expanded', 'false'); senseList.innerHTML = '';
    $('meaning-editor-title').textContent = 'Meaning to save'; $('meaning-editor-subtitle').textContent = 'Type a custom meaning or find dictionary meanings above';
    btnSave.innerHTML = '<i class="fa-solid fa-bookmark"></i> Save meaning';
  };

  const resetModal = () => {
    generation += 1; entrySession?.close(); entrySession = null; imageScoringSession?.clear(); imageScoringSession = null;
    imageReviewController?.destroy(); imageReviewController = null; cancelImageReview?.(); cancelImageReview = null; pendingImageFeedback = [];
    imageReviewRoot.hidden = true; modal.classList.remove('is-picking-images'); modal.classList.remove('active'); preview.style.display = 'none';
    input.value = bulkInput.value = ''; clearSenseState(); fieldIds.forEach(id => { $(id).value = ''; });
    formStatus.textContent = bulkStatus.textContent = ''; $('bulk-word-count').textContent = '0 words';
    $('bulk-import-progress').hidden = true; bulkResults = []; bulkResultsList.innerHTML = '';
    resetAsyncControls(); setAddMode('single', false); currentFetchedData = null;
  };
  const closeModal = () => { resetModal(); onClose(); };

  const reviewPreparedImages = words => {
    pendingImageFeedback = [];
    if (words.every(w => !w.imageUrl && !w.imageCandidates?.length)) return Promise.resolve(words.map(({ imageCandidates, ...w }) => w));
    return new Promise(resolve => {
      const wasBulk = !bulkPanel.hidden, box = modal.querySelector('.sense-modal-box'), prevScroll = box.scrollTop, tabs = modal.querySelector('.add-mode-tabs'), imgTitle = modal.querySelector('.add-word-title-images');
      singlePanel.hidden = bulkPanel.hidden = tabs.hidden = true; imageReviewRoot.hidden = false; modal.classList.add('is-picking-images');
      if (imgTitle) { imgTitle.hidden = false; imgTitle.textContent = words.length === 1 ? 'Choose an image' : 'Choose your images'; }
      const finish = res => {
        imageReviewController?.destroy(); imageReviewController = null; cancelImageReview = null; imageReviewRoot.hidden = true; imageReviewRoot.replaceChildren();
        modal.classList.remove('is-picking-images'); if (imgTitle) imgTitle.hidden = true; tabs.hidden = false; singlePanel.hidden = wasBulk; bulkPanel.hidden = !wasBulk;
        box.scrollTop = prevScroll; if (!res) pendingImageFeedback = []; resolve(res);
      };
      cancelImageReview = () => finish(null); box.scrollTop = 0;
      imageReviewController = mountImageReview(imageReviewRoot, words, {
        imageScoringSession, imageSearchOptions: getEntrySession().options, allowSkipPending: true, onFeedback: () => {},
        onApply: (r, { feedback = [] } = {}) => { pendingImageFeedback = feedback; finish(r); }, onCancel: () => finish(null),
        originalWords: words.map(w => ({ ...w, imageUrl: '', imageSourceUrl: '', imageAttribution: '', imageLicense: '', imageSearchQuery: '' })),
        excludeUrls: driveSync.getWords().flatMap(w => [w.imageUrl, w.imageSourceUrl]).filter(Boolean)
      });
    });
  };

  const syncCourse = () => {
    const nc = driveSync.getActiveCourseId(), nl = getTranslationLanguage(); if (nc === activeCourseId && nl === activeLang) return;
    activeCourseId = nc; activeLang = nl; const wasOpen = modal.classList.contains('active'); resetModal(); if (wasOpen) openModal();
  };
  window.addEventListener('storage', event => { if (event.key === 'keepvocab_settings') syncCourse(); });
  ['keepvocab:course-changed', 'keepvocab:data-changed', 'focus'].forEach(ev => window.addEventListener(ev, syncCourse));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.classList.contains('active')) { e.stopImmediatePropagation(); closeModal(); } }, true);

  const persistFocusedDraft = () => {
    if (!focusedSenseId || !senseDrafts.has(focusedSenseId)) return;
    const prev = senseDrafts.get(focusedSenseId), def = $('add-word-definition').value.trim(), edited = def !== (prev.definition || '');
    const fields = { definition: def, usageNote: $('add-word-usage-note').value.trim(), phonetic: $('add-word-phonetic').value.trim(), partOfSpeech: $('add-word-pos').value.trim() || 'unknown', translation: $('add-word-translation').value.trim(), example: $('add-word-example').value.trim() };
    const changes = Object.fromEntries(Object.entries(fields).filter(([k, v]) => v !== (prev[k] || (k === 'partOfSpeech' ? 'unknown' : ''))));
    if (grouping && Object.keys(changes).length) { choseRawMeaning = true; groupedSelectionMembers = new Set([...selectedSenseIds].flatMap(id => meaningMemberKeys(senseDrafts.get(id)))); }
    senseDrafts.set(focusedSenseId, { ...prev, ...changes, ...(edited ? { sourceDefinition: def, sourceFingerprint: '', explanationSource: 'manual' } : {}) });
  };

  const loadFocusedDraft = () => {
    const d = senseDrafts.get(focusedSenseId); if (!d) return;
    $('add-word-pos').value = d.partOfSpeech || 'unknown'; $('add-word-phonetic').value = d.phonetic || currentFetchedData?.phonetic || '';
    $('add-word-definition').value = d.definition || ''; $('add-word-usage-note').value = d.usageNote || '';
    $('add-word-translation').value = d.translation || ''; $('add-word-example').value = d.example || '';
    $('meaning-editor-title').textContent = `Edit meaning ${[...senseDrafts.keys()].indexOf(focusedSenseId) + 1}`;
    $('meaning-editor-subtitle').textContent = selectedSenseIds.size > 1 ? `${selectedSenseIds.size} meanings will be grouped in one word card` : 'This meaning will be tracked inside the word card';
  };

  const unmergeSenseGroup = async sense => {
    persistFocusedDraft();
    const entry = currentFetchedData, word = entry?.word || input.value.trim(), originals = originalSenses(sense).map(i => ({ ...i, word: i.word || word }));
    if (originals.length < 2) return;
    const session = meaningReviewSession;
    for (let i = 0; i < originals.length; i++) for (let j = i + 1; j < originals.length; j++) {
      if (String(originals[i].partOfSpeech || '').toLowerCase() !== String(originals[j].partOfSpeech || '').toLowerCase()) continue;
      const { record } = await recordMeaningJudgment(word, originals[i], originals[j], false, { correctionAction: 'unmerge', surface: 'add-word', modelTag: entry.meaningEquivalenceModel });
      session.records = [...session.records.filter(r => r.key !== record.key), record];
    }
    if (currentFetchedData !== entry) return;
    const state = { drafts: [...senseDrafts.values()], selected: new Set(selectedSenseIds), focused: focusedSenseId };
    const regrouped = await consolidateEntrySenses(entry, { ...getEntrySession().options, reuseSemanticScoresOnly: true, meaningLearningState: session, ...(entry?.senseConsolidation?.source === 'local' ? { consolidateSenses: false } : {}) });
    if (currentFetchedData !== entry) return;
    currentFetchedData = regrouped; renderSenses(regrouped, state);
    formStatus.textContent = `Unmerged ${originals.length} meanings for “${word}”. They are separate for this lookup.`;
  };

  const renderSenseOptions = () => {
    senseList.innerHTML = ''; const senses = [...senseDrafts.values()], wordText = currentFetchedData?.word || input.value.trim(), ukOn = isUkrainianTranslationEnabled();
    $('sense-count-label').textContent = `${selectedSenseIds.size} of ${senses.length} selected`;
    btnSave.innerHTML = `<i class="fa-solid fa-bookmark"></i> Save ${selectedSenseIds.size} meaning${selectedSenseIds.size === 1 ? '' : 's'}`;
    senseList.setAttribute('aria-busy', String(grouping));
    document.querySelectorAll('[data-meaning-mode]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.meaningMode === meaningMode)); b.disabled = grouping || (b.dataset.meaningMode === 'raw' && !entrySensesForMode(currentFetchedData, 'raw').length); });
    toggleSenses.hidden = senses.length <= 5; toggleSenses.setAttribute('aria-expanded', String(showAllSenses)); toggleSenses.textContent = showAllSenses ? 'Show fewer meanings' : `Show all ${senses.length} meanings`;
    senses.forEach((sense, index) => {
      const selected = selectedSenseIds.has(sense.id); if (!showAllSenses && index >= 5 && !selected) return;
      const merged = meaningMode === 'grouped' ? originalSenses(sense) : [], isMerged = merged.length > 1;
      const posLabel = (meaningMode === 'raw' ? sense.rawPartOfSpeech : null) || sense.partOfSpeech || 'unknown';
      const mainDef = meaningMode === 'raw' ? sense.rawDefinition : definitionForLearning({ ...sense, word: wordText }), ex = exampleForLearning({ ...sense, word: wordText });
      const button = el('button', {
        type: 'button', className: `sense-option${selected ? ' selected' : ''}${focusedSenseId === sense.id ? ' focused' : ''}`, dataset: { senseId: sense.id }, 'aria-pressed': String(selected),
        onClick: () => {
          persistFocusedDraft();
          if (selectedSenseIds.has(sense.id) && selectedSenseIds.size > 1) selectedSenseIds.delete(sense.id); else selectedSenseIds.add(sense.id);
          if (grouping) { choseRawMeaning = true; groupedSelectionMembers = new Set([...selectedSenseIds].flatMap(id => meaningMemberKeys(senseDrafts.get(id)))); }
          focusedSenseId = selectedSenseIds.has(sense.id) ? sense.id : [...selectedSenseIds][0] || null;
          renderSenseOptions(); loadFocusedDraft();
          formStatus.textContent = `${selectedSenseIds.size} meaning${selectedSenseIds.size === 1 ? '' : 's'} selected. Each keeps its own definition, example, and review progress.`;
        }
      }, el('span', { className: 'sense-option-check', html: selected ? '<i class="fa-solid fa-check"></i>' : '' }), el('span', { className: 'sense-option-body' },
        el('span', { className: 'sense-option-meta', text: `${index + 1}. ${posLabel}${isMerged ? ` · ${merged.length} merged` : ''}` }), el('strong', { text: mainDef }),
        isMerged && mergedDefinitionList(sense), sense.usageNote && el('small', { text: `When to use it: ${sense.usageNote}` }),
        ukOn && sense.translationLanguage === 'uk' && sense.translation && el('small', { lang: 'uk', text: sense.translation }), ex && el('small', { text: `“${ex}”` })));
      const unmergeBtn = isMerged && !grouping ? el('button', { type: 'button', className: 'sense-unmerge-btn', text: 'Unmerge', 'aria-label': `Unmerge ${merged.length} meanings for ${mainDef}`, onClick: () => { const entry = currentFetchedData; showUnmergeReview(unmergeBtn, merged, { onConfirm: async () => { if (currentFetchedData === entry) await unmergeSenseGroup(sense); } }); } }) : null;
      senseList.appendChild(el('div', { className: 'sense-option-row', dataset: { meaningMembers: JSON.stringify(meaningMemberKeys(sense)) } }, button, unmergeBtn));
    });
  };

  const renderSenses = (data, previous = null) => {
    const groupingAvailable = Boolean(data.meaningGroupingProvider); $('add-word-meaning-modes').hidden = !groupingAvailable;
    if (!groupingAvailable || grouping) { meaningPairReview?.destroy(); meaningPairReview = null; $('add-word-meaning-review').replaceChildren(); }
    else if (!previous || previous.progressive) {
      meaningPairReview?.destroy(); const session = meaningReviewSession = { records: [] }, rev = generation;
      meaningPairReview = mountMeaningPairReview($('add-word-meaning-review'), data, {
        sessionRecords: () => session.records,
        onChange: async record => {
          if (meaningReviewSession !== session || generation !== rev) return;
          session.records = [...session.records.filter(r => r.key !== record.key), record]; persistFocusedDraft();
          const entry = currentFetchedData, state = { drafts: [...senseDrafts.values()], selected: new Set(selectedSenseIds), focused: focusedSenseId };
          try {
            const regrouped = await consolidateEntrySenses(entry, { ...getEntrySession().options, reuseSemanticScoresOnly: true, meaningLearningState: session });
            if (currentFetchedData === entry && generation === rev) { currentFetchedData = regrouped; renderSenses(regrouped, state); formStatus.textContent = 'The grouped meanings have been updated.'; }
          } catch { if (currentFetchedData === entry && generation === rev) formStatus.textContent = 'Could not update the grouped meanings. Please try again.'; }
        }
      });
    }
    showAllSenses = previous?.progressive ? previous.showAll : false; meaningMode = 'grouped'; modeStates = new Map();
    senseDrafts = new Map(entrySensesForMode(data).map((s, i) => { const id = String(s.id || i); return [id, { ...s, id, phonetic: data.phonetic || '', audioUrl: data.audioUrl || '' }]; }));
    draftBaseline = new Map(senseDrafts); focusedSenseId = senseDrafts.keys().next().value || null; selectedSenseIds = new Set(focusedSenseId ? [focusedSenseId] : []);
    if (previous) { const r = remapMeaningDrafts(previous, [...senseDrafts.values()]); senseDrafts = r.drafts; selectedSenseIds = r.selected; focusedSenseId = r.focused; }
    const { warning, lines } = consolidationStatusMessages(data, { single: true });
    const rerender = () => {
      if (notesEl) { notesEl.replaceChildren(...(warning ? [el('p', { className: 'sense-helper consolidation-warning', role: 'alert', text: warning })] : [])); notesEl.hidden = !lines.length; }
      renderSenseOptions(); loadFocusedDraft();
    };
    if (previous?.progressive) {
      const fRow = document.activeElement?.closest?.('[data-meaning-members]'), fMem = fRow ? JSON.parse(fRow.dataset.meaningMembers) : [];
      updateAnimatedLayout(senseList, rerender, { selector: '[data-meaning-members]', keys: r => JSON.parse(r.dataset.meaningMembers) });
      if (fMem.length) [...senseList.children].find(r => JSON.parse(r.dataset.meaningMembers).some(k => fMem.includes(k)))?.querySelector('.sense-option')?.focus({ preventScroll: true });
    } else rerender();
    formStatus.textContent = lines.length ? lines.join(' ') : 'Choose the meanings you use. Dictionary examples are included when available; you can save without an example.';
  };

  document.querySelectorAll('[data-meaning-mode]').forEach(btn => btn.addEventListener('click', () => {
    const next = btn.dataset.meaningMode; if (grouping || next === meaningMode || !currentFetchedData) return;
    persistFocusedDraft(); modeStates.set(meaningMode, { senseDrafts, selectedSenseIds, focusedSenseId, showAllSenses }); meaningMode = next;
    ({ senseDrafts, selectedSenseIds, focusedSenseId, showAllSenses } = modeStates.get(next) || (() => {
      const d = entrySensesForMode(currentFetchedData, next).map((s, i) => [`${next}-${i}`, { ...s, id: `${next}-${i}`, rawDefinition: s.definition, rawPartOfSpeech: s.partOfSpeech }]), f = d[0]?.[0] || null;
      return { senseDrafts: new Map(d), selectedSenseIds: new Set(f ? [f] : []), focusedSenseId: f, showAllSenses: false };
    })());
    renderSenseOptions(); loadFocusedDraft();
    formStatus.textContent = next === 'raw' ? 'Original dictionary definitions. Select the definitions you want to save.' : 'Grouped meanings cover the dictionary definitions. Select the meanings you want to save.';
  }));

  $('btn-header-quick-add')?.addEventListener('click', openModal);
  toggleSenses.addEventListener('click', () => { persistFocusedDraft(); showAllSenses = !showAllSenses; renderSenseOptions(); });
  $('single-add-tab').addEventListener('click', () => setAddMode('single')); $('bulk-add-tab').addEventListener('click', () => setAddMode('bulk'));
  ['btn-close-add-modal', 'btn-cancel-add-modal', 'btn-cancel-bulk-add'].forEach(id => $(id).addEventListener('click', closeModal));

  bulkInput.addEventListener('input', () => {
    generation += 1; resetAsyncControls(); const terms = parseBulkWordList(bulkInput.value, Number.MAX_SAFE_INTEGER);
    $('bulk-word-count').textContent = `${terms.length} word${terms.length === 1 ? '' : 's'}`;
    bulkStatus.textContent = terms.length > MAX_BULK_WORDS ? `You can import up to ${MAX_BULK_WORDS} words at once.` : '';
    bulkResults = []; bulkResultsList.innerHTML = ''; bulkSave.disabled = true; $('bulk-import-progress').hidden = true; bulkRetry.hidden = true;
  });

  async function runBulkLookup({ isRetry = false } = {}) {
    const terms = isRetry ? null : parseBulkWordList(bulkInput.value, Number.MAX_SAFE_INTEGER);
    const totalCount = isRetry ? bulkResults.filter(r => r.status !== 'ready').length : terms.length;
    if (!totalCount) return !isRetry && bulkInput.focus();
    if (!isRetry && totalCount > MAX_BULK_WORDS) { bulkStatus.textContent = `This list has ${totalCount} words. Keep the first ${MAX_BULK_WORDS} or split it into smaller batches.`; return; }
    const { isCurrent, lookup, translationLanguage, sessionOptions } = beginOperation(), startedAt = Date.now(), phase = isRetry ? 'Retrying missing meanings' : 'Finding meanings';
    bulkPrepare.disabled = true; if (isRetry) bulkRetry.disabled = true; else bulkPrepare.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Finding meanings…';
    bulkStatus.textContent = isRetry ? `Retrying only ${totalCount} missing word${totalCount === 1 ? '' : 's'}…` : `Looking up ${totalCount} word${totalCount === 1 ? '' : 's'}…`;
    updateBulkProgress({ completed: 0, total: totalCount, phase, startedAt });
    try {
      const opts = { signal: sessionOptions.signal, delayMs: BULK_LOOKUP_DELAY_MS, retries: 2, retryDelayMs: isRetry ? 1000 : 750, onProgress: ({ completed, total, term }) => { if (isCurrent()) { bulkStatus.textContent = `${isRetry ? 'Retrying' : 'Looking up'} ${completed} of ${total}: ${term}`; updateBulkProgress({ completed, total, phase, startedAt }); } } };
      const lookedUp = isRetry ? await retryMissingBulkWords(bulkResults, term => lookup(term, { learnerExplanations: false }), opts) : await lookupBulkWords(terms, term => lookup(term, { learnerExplanations: false }), opts);
      if (!isCurrent()) return;
      if (!isRetry) bulkStatus.textContent = 'Preparing clear meanings…';
      bulkResults = dedupeBulkResults(await prepareBulkLearnerExplanations(lookedUp, { ...sessionOptions, translationLanguage }));
      if (!isCurrent()) return;
      renderBulkResults();
      const rem = bulkResults.filter(r => r.status !== 'ready').length, merged = lookedUp.length - bulkResults.length;
      updateBulkProgress({ completed: isRetry ? totalCount : lookedUp.length, total: isRetry ? totalCount : lookedUp.length, phase: isRetry ? 'Retry finished' : 'Meanings ready', startedAt, finished: true });
      bulkStatus.textContent = isRetry
        ? (rem ? `${totalCount - rem} recovered; ${rem} still need${rem === 1 ? 's' : ''} a meaning. You can retry again or enter it manually.` : `All ${bulkResults.length} meanings are ready. Review them, then save.`)
        : (rem ? `${bulkResults.length - rem} ready; ${rem} need${rem === 1 ? 's' : ''} a manual definition.` : `${bulkResults.length} words ready${merged ? `; ${merged} corrected duplicate${merged === 1 ? ' was' : 's were'} merged` : ''}. Review the meanings, then save. Examples are optional.`);
    } catch (err) { if (!isRetry && isCurrent()) { bulkStatus.textContent = err.message || 'Some meanings could not be loaded. Try again.'; showToast(bulkStatus.textContent, 'error'); } else if (isRetry) throw err; }
    finally { if (isCurrent()) { bulkPrepare.disabled = false; if (isRetry) bulkRetry.disabled = false; else bulkPrepare.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Find meanings'; } }
  }
  bulkPrepare.addEventListener('click', () => runBulkLookup());
  bulkRetry.addEventListener('click', () => runBulkLookup({ isRetry: true }));

  async function savePreparedItems(items, { button, statusEl, isBulk = false }) {
    const { isCurrent, courseId, translationLanguage, sessionOptions } = beginOperation(), origHtml = button.innerHTML, startedAt = Date.now();
    const scoring = createImageScoringSession(); imageScoringSession?.clear(); imageScoringSession = scoring;
    const imgCtrl = isBulk ? (bulkImageController = new AbortController()) : null; button.disabled = true;
    if (isBulk) { bulkSkip.hidden = false; bulkSkip.disabled = false; updateBulkProgress({ completed: 0, total: items.length, phase: 'Choosing images', startedAt }); }
    try {
      const enriched = await prepareWordsForLibrary(items, {
        ...sessionOptions, courseId, translationLanguage, imageScoringSession: scoring, existingWords: driveSync.getWords(), ...(imgCtrl ? { skipImagesSignal: imgCtrl.signal } : {}),
        onProgress: ({ completed, total, word }) => { if (isCurrent() && !imgCtrl?.signal.aborted) { statusEl.textContent = isBulk ? `Choosing image ${completed} of ${total}: ${word}` : `Choosing image ${completed} of ${total}…`; button.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Choosing images ${completed}/${total}`; if (isBulk) updateBulkProgress({ completed, total, phase: 'Choosing images', startedAt }); } }
      });
      if (imgCtrl && bulkImageController === imgCtrl) { bulkImageController = null; bulkSkip.hidden = true; }
      if (!isCurrent()) return;
      const reviewedItems = await reviewPreparedImages(enriched); if (!isCurrent()) return;
      if (!reviewedItems) { button.disabled = false; button.innerHTML = origHtml; return; }
      const saved = driveSync.addWords(reviewedItems); saveImageFeedback(); driveSync.setActiveNotebook(saved[0].notebook); closeModal();
      showToast(isBulk ? `Saved ${saved.length} words to ${saved[0].notebook}.` : `Saved ${saved.length} meaning${saved.length === 1 ? '' : 's'} of “${saved[0].word}” to ${saved[0].notebook}.`);
      onSaved(saved);
    } catch (err) { if (isCurrent()) { pendingImageFeedback = []; if (isBulk) statusEl.textContent = err.message; showToast(err.message, 'error'); button.disabled = false; button.innerHTML = origHtml; } }
    finally { scoring.clear(); if (imageScoringSession === scoring) imageScoringSession = null; if (imgCtrl && bulkImageController === imgCtrl) { bulkImageController = null; bulkSkip.hidden = true; } }
  }

  bulkSave.addEventListener('click', () => {
    const items = bulkResults.map(r => bulkResultToWord(r, r.selectedSenseIndex || 0, r.manualDefinition || ''));
    if (!items.length || items.some(i => !i.definition)) { bulkStatus.textContent = 'Every word needs an intended meaning before the list can be saved.'; return; }
    void savePreparedItems(items, { button: bulkSave, statusEl: bulkStatus, isBulk: true });
  });
  bulkSkip.addEventListener('click', () => { bulkSkip.disabled = true; bulkStatus.textContent = 'Saving words without image suggestions…'; bulkImageController?.abort(); });
  input.addEventListener('input', () => {
    generation += 1; resetAsyncControls(); if (!currentFetchedData) return;
    currentFetchedData = null; preview.style.display = 'none'; clearSenseState(); fieldIds.forEach(id => { $(id).value = ''; });
    formStatus.textContent = 'The spelling changed. Fetch meanings again, or enter the intended meaning manually.';
  });

  async function lookupSingleWord() {
    if (btnFetch.disabled) return; const w = input.value.trim(); if (!w) return input.focus();
    const { isCurrent, lookup } = beginOperation(); choseRawMeaning = false; btnFetch.disabled = true; btnFetch.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Finding meanings…';
    meaningLookupController = new AbortController(); const { signal } = meaningLookupController; let showedRaw = false;
    const showProgress = (data, final = false) => {
      if (!isCurrent() || signal.aborted) return; if (showedRaw) persistFocusedDraft();
      const prev = showedRaw ? { drafts: [...senseDrafts.values()], selected: new Set(selectedSenseIds), focused: focusedSenseId, baseline: draftBaseline, progressive: true, showAll: showAllSenses, selectedMembers: choseRawMeaning ? groupedSelectionMembers : new Set() } : null;
      currentFetchedData = data; grouping = !final; btnSave.disabled = grouping; input.value = data.word; $('prev-w-title').textContent = data.word; $('prev-w-phonetic').textContent = data.phonetic || '';
      preview.style.display = 'block'; renderSenses(data, prev);
      if (!final) { if (!showedRaw) { groupedSelectionMembers = new Set([...selectedSenseIds].flatMap(id => meaningMemberKeys(senseDrafts.get(id)))); showAllSenses = true; renderSenseOptions(); } formStatus.textContent = 'Grouping equivalent meanings. You can select meanings now.'; showedRaw = true; }
    };
    try {
      const data = await lookup(w, { signal, onRawMeanings: async entry => {
        if (entry.aiGenerated) return; showProgress(entry);
        if (!document.hidden && window.requestAnimationFrame) await new Promise(res => { const t = setTimeout(res, 120); window.requestAnimationFrame(() => setTimeout(() => { clearTimeout(t); res(); }, 0)); });
      } });
      if (!isCurrent()) return; showProgress(data, true);
      if (currentFetchedData.aiGenerated) formStatus.textContent = isUkrainianTranslationEnabled() ? 'AI suggestion — review the English meaning and Ukrainian translation before saving.' : 'AI suggestion — review the meaning before saving.';
      if (isUkrainianTranslationEnabled() && currentFetchedData.senses.some(s => s.translationLanguage !== 'uk')) formStatus.textContent = 'Some Ukrainian translations are unavailable. Enter them manually or save the English meaning and add a translation later.';
      if (currentFetchedData.correctedFrom) formStatus.textContent = `Spelling corrected from “${currentFetchedData.correctedFrom}” to “${currentFetchedData.word}”. Review the meaning before saving.`;
      preview.style.display = 'block';
    } catch (err) {
      if (!isCurrent()) return; grouping = false; btnSave.disabled = false;
      if (showedRaw && currentFetchedData) { showProgress(currentFetchedData, true); formStatus.textContent = 'Grouping could not finish. You can still save a displayed meaning.'; return; }
      currentFetchedData = null; preview.style.display = 'none'; formStatus.textContent = err.message || 'Lookup failed. You can still enter the exact meaning manually below.'; showToast(err.message || 'Could not fetch word details.', 'error');
    } finally { if (isCurrent()) { meaningLookupController = null; btnFetch.disabled = false; btnFetch.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> Find meanings'; } }
  }
  $('add-word-lookup-form').addEventListener('submit', e => { e.preventDefault(); lookupSingleWord(); });

  btnSave.addEventListener('click', () => {
    const wordText = input.value.trim(); if (!wordText || grouping) return;
    persistFocusedDraft(); const drafts = [...selectedSenseIds].map(id => senseDrafts.get(id)).filter(Boolean);
    const items = currentFetchedData && drafts.length ? drafts.map(s => wordEntryToWord({ ...currentFetchedData, senses: [s], additionalSenses: [] }, 0, driveSync.getActiveCourseId()))
      : [{ word: wordText, phonetic: $('add-word-phonetic').value.trim(), partOfSpeech: $('add-word-pos').value.trim() || 'unknown', definition: $('add-word-definition').value.trim(), usageNote: $('add-word-usage-note').value.trim(), explanationSource: 'manual', translation: $('add-word-translation').value.trim(), translationLanguage: getTranslationLanguage(), example: $('add-word-example').value.trim(), lemma: wordText, acceptedForms: [wordText], grammaticalTags: [] }];
    if (items.some(i => !i.definition)) { formStatus.textContent = 'Choose a dictionary meaning or write the intended definition before saving.'; $('add-word-definition').focus(); return; }
    void savePreparedItems(items, { button: btnSave, statusEl: formStatus });
  });
  return { open: openModal, close: closeModal };
}
