import { updateAnimatedLayout } from '../utils/animatedLayout.js';
import { createImageScoringSession } from '../services/imagePixels.js';
import { canAutoSelectImage, imageChoiceLabels, IMAGE_REVIEW_BATCH_SIZE } from '../services/imagePolicy.js';
import { recordImagePreference } from '../services/imageLearning.js?v=18908';
import { escapeHtml } from '../utils/html.js?v=18908';
import { findRelevantImages, imageSelectionPatch, imageIdentityKeys } from '../services/imageSearch.js?v=18908';
import { safeImageUrl as safeImage, safeImageSourceUrl as safeLink, savedWordImage as currentImage } from '../utils/imageUrls.js';

let reviewId = 0;
const clone = v => typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
const ids = img => imageIdentityKeys({ url: safeImage(img?.url), sourceUrl: safeLink(img?.sourceUrl) });
const isPending = img => img?.ml?.screening === 'pending';

export function renderImageUncertaintyBadge(image) {
  if (!image?.ml?.uncertain && !image?.ml?.belowThreshold) return '';
  const msg = image.ml.screening === 'not-scored' ? 'Not checked — image matching could not finish. Check that this image fits the meaning.' : 'Uncertain match — check that this image fits the meaning.';
  return `<span class="image-match-warning" role="img" aria-label="${msg}" title="${msg}"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i></span>`;
}

export function mountImageReview(container, words, { imageScoringSession: suppliedSession, imageSearchOptions = {}, onApply = () => {}, onCancel = () => {}, findImages = findRelevantImages, onProgress = () => {}, excludeUrls = [], originalWords = null, onFeedback = recordImagePreference, allowSkipPending = false } = {}) {
  let session = suppliedSession || createImageScoringSession(), active = true, applying = false, applyError = '';
  const headingId = `image-review-heading-${++reviewId}`;
  const rows = (Array.isArray(words) ? words : []).map((word, idx) => {
    const original = clone(word), candidates = (Array.isArray(word.imageCandidates) ? word.imageCandidates : []).filter(i => safeImage(i?.url)).map(clone);
    const proposal = candidates.find(i => i.url === word.imageUrl && !isPending(i)) || currentImage(word) || candidates.find(i => !isPending(i)) || null;
    if (!candidates.length && proposal) candidates.push(proposal);
    delete original.imageCandidates;
    if (Array.isArray(originalWords)) Object.assign(original, imageSelectionPatch(currentImage(originalWords[idx] || {})));
    const automatic = canAutoSelectImage(candidates);
    return { original, proposal, candidates, visibleCount: IMAGE_REVIEW_BATCH_SIZE, automatic, explicit: false, decision: automatic ? 'keep' : 'pending', viewed: new Set(), seen: new Set([...ids(proposal), ...candidates.flatMap(ids)]), page: Array.isArray(word.imageCandidates) && word.imageCandidates.length ? 1 : 0, revision: 0, controller: null, loading: false, error: '' };
  });

  const reserved = idx => new Set([...excludeUrls.flatMap(url => imageIdentityKeys({ url })), ...rows.flatMap((r, i) => i === idx ? [] : [currentImage(r.original), r.decision === 'skip' ? null : r.proposal].flatMap(ids))]);
  const conflict = (idx, img) => ids(img).some(u => reserved(idx).has(u));
  const counts = () => ({ total: rows.length, kept: rows.filter(r => r.decision === 'keep').length, skipped: rows.filter(r => r.decision === 'skip').length, pending: rows.filter(r => r.decision === 'pending').length, loading: rows.filter(r => r.loading).length });

  function rememberVisible(idx) {
    const w = globalThis.innerWidth || globalThis.document?.documentElement?.clientWidth, h = globalThis.innerHeight || globalThis.document?.documentElement?.clientHeight;
    if (!w || !h) return;
    for (const img of container.querySelectorAll?.(`[data-image-review-index="${idx}"][data-image-review-action="choose"] img`) || []) {
      if (!img.complete || !img.naturalWidth) continue;
      const cand = rows[idx].candidates[Number(img.closest('[data-image-review-candidate]').dataset.imageReviewCandidate)];
      if (!cand || conflict(idx, cand)) continue;
      const r = img.getBoundingClientRect(), area = r.width * r.height, vis = Math.max(0, Math.min(r.right, w) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, h) - Math.max(r.top, 0));
      if (area > 0 && vis / area >= .5) rows[idx].viewed.add(cand.url);
    }
  }

  const render = () => updateAnimatedLayout(container, renderContent, { selector: '[data-image-review-key]', keys: n => [n.dataset?.imageReviewKey], preserveAnchor: false });
  function renderContent() {
    if (!active) return;
    const progress = counts(), single = rows.length === 1, addSingle = allowSkipPending && single, focus = globalThis.document?.activeElement;
    const focused = focus?.dataset?.imageReviewAction && container.contains?.(focus) ? { ...focus.dataset } : null;
    if (focused?.imageReviewKey) focused.url = JSON.parse(focused.imageReviewKey)[1];
    container.innerHTML = `<section class="image-review ${single ? 'image-review--single' : ''}" aria-labelledby="${headingId}"><header class="image-review__heading"><div><h2 id="${headingId}">${single ? 'Choose an image' : 'Choose your images'}</h2></div></header><div class="image-review__grid">${rows.map((row, idx) => {
      const chosen = row.decision === 'keep' ? row.proposal : null, existing = currentImage(row.original), firstOk = row.candidates.findIndex(c => !isPending(c) && !conflict(idx, c)), busy = row.loading || row.candidates.some(isPending);
      const status = row.loading ? 'Finding more images…' : row.error || (row.decision === 'skip' ? (existing ? 'Current image kept.' : 'No image. Your word and meaning will still be saved.') : chosen ? (row.automatic && !row.explicit ? 'Suggested photo. You can change it.' : 'Selected. Save to use this image.') : row.candidates[0]?.ml?.screening === 'not-scored' ? 'Image matching could not finish. These suggestions have not been checked.' : row.candidates[0]?.ml?.belowThreshold ? 'No images passed the match threshold. Choose from the closest matches.' : 'Tap an image to select it.');
      return `<article class="image-review__card ${chosen ? 'is-kept' : row.decision === 'skip' ? 'is-without-image' : ''}" aria-busy="${busy}"><div class="image-review__meaning"><h3>${escapeHtml(row.original.word)}</h3><p>${escapeHtml(row.original.definition)}</p></div>${row.candidates.length ? `<div class="image-review__choices" role="radiogroup" aria-label="Image options for ${escapeHtml(row.original.word)}">${row.candidates.slice(0, row.visibleCount).map((c, ci) => {
        const sel = chosen?.url === c.url, key = escapeHtml(JSON.stringify([idx, c.url]));
        if (isPending(c)) return `<div class="image-review__choice image-review__placeholder" data-image-review-key="${key}" aria-label="Image ${ci + 1} waiting to be checked" aria-busy="true"><span class="image-review__skeleton" aria-hidden="true"></span><span class="image-review__choice-label">Checking image…</span></div>`;
        const warn = renderImageUncertaintyBadge(c);
        return `<button type="button" role="radio" aria-checked="${sel}" tabindex="${sel || (!chosen && ci === firstOk) ? 0 : -1}" class="image-review__choice ${sel ? 'is-selected' : ''}" data-image-review-key="${key}" data-image-review-action="choose" data-image-review-index="${idx}" data-image-review-candidate="${ci}" aria-label="Choose image ${ci + 1} for ${escapeHtml(row.original.word)}${warn ? (c.ml?.screening === 'not-scored' ? ' — not checked' : ' — uncertain match') : ''}" ${applying || conflict(idx, c) ? 'disabled' : ''}><img src="${escapeHtml(safeImage(c.thumbnailUrl) || safeImage(c.url))}" alt="${escapeHtml(c.title || `Option ${ci + 1}`)}" loading="${ci < 9 ? 'eager' : 'lazy'}" decoding="async"><span class="image-review__choice-check" aria-hidden="true"><i class="fa-solid fa-check"></i></span><span class="image-review__choice-label">${warn}${sel ? 'Selected' : `Option ${ci + 1}`}</span></button>`;
      }).join('')}</div>` : '<div class="image-review__empty"><i class="fa-regular fa-image" aria-hidden="true"></i><span>No images yet. You can add one later.</span></div>'}<div class="image-review__row-actions">${row.proposal ? `<button type="button" class="image-review__secondary" data-image-review-action="wrong" data-image-review-index="${idx}" ${applying ? 'disabled' : ''}>Wrong meaning</button><button type="button" class="image-review__secondary" data-image-review-action="background" data-image-review-index="${idx}" ${applying ? 'disabled' : ''}>Target too small / in background</button>` : ''}<button type="button" class="image-review__secondary" data-image-review-action="next" data-image-review-index="${idx}" ${busy || applying ? 'disabled' : ''}><i class="fa-solid fa-rotate" aria-hidden="true"></i> ${row.loading ? 'Searching…' : row.candidates.length ? 'Find more' : 'Find images'}</button>${addSingle ? '' : `<button type="button" class="image-review__secondary" data-image-review-action="skip" data-image-review-index="${idx}" aria-pressed="${row.decision === 'skip'}" ${applying ? 'disabled' : ''}>${existing ? 'Keep current image' : 'No image'}</button>`}</div><p class="image-review__status ${row.error ? 'image-review__error' : ''}" role="status" aria-live="polite">${escapeHtml(status)}</p>${chosen ? `<p class="image-review__credit">${safeLink(chosen.sourceUrl) ? `<a href="${escapeHtml(safeLink(chosen.sourceUrl))}" target="_blank" rel="noopener noreferrer">${escapeHtml(chosen.attribution || chosen.source || 'Image source')}</a>` : escapeHtml(chosen.attribution || chosen.source || '')}${chosen.license ? ` · ${escapeHtml(chosen.license)}` : ''}</p>` : ''}</article>`;
    }).join('')}</div><footer class="image-review__footer">${single ? '' : `<span class="image-review__count">${progress.kept} of ${progress.total} images selected</span>`}<button type="button" class="image-review__back" data-image-review-action="cancel" ${applying ? 'disabled' : ''}>Back</button>${addSingle && progress.kept ? `<button type="button" class="image-review__secondary" data-image-review-action="skip" data-image-review-index="0" ${applying ? 'disabled' : ''}>Save without image</button>` : ''}<button type="button" class="image-review__save" data-image-review-action="apply" ${!rows.length || (!allowSkipPending && progress.pending) || applying ? 'disabled' : ''}>${applying ? 'Saving…' : allowSkipPending ? (single ? (progress.kept ? 'Save word' : 'Save without image') : `Save ${rows.length} words`) : 'Save images'}</button></footer>${applyError ? `<p class="image-review__status image-review__error" role="alert">${escapeHtml(applyError)}</p>` : ''}</section>`;
    if (focused) {
      if (focused.url) focused.imageReviewCandidate = rows[Number(focused.imageReviewIndex)]?.candidates.findIndex(i => i.url === focused.url);
      container.querySelector?.(`[data-image-review-action="${focused.imageReviewAction}"]${focused.imageReviewIndex != null ? `[data-image-review-index="${Number(focused.imageReviewIndex)}"]` : ''}${focused.imageReviewCandidate != null ? `[data-image-review-candidate="${Number(focused.imageReviewCandidate)}"]` : ''}`)?.focus?.({ preventScroll: true });
    }
    try { onProgress(progress); } catch { /* ignore */ }
  }

  async function nextImage(idx) {
    const row = rows[idx];
    if (row.loading || applying) return;
    if (row.visibleCount < row.candidates.length) { row.visibleCount += IMAGE_REVIEW_BATCH_SIZE; return render(); }
    if (row.candidates.some(isPending)) return;
    if (session.closed) session = createImageScoringSession();
    row.controller?.abort();
    const ctrl = row.controller = new AbortController(), rev = ++row.revision, kept = row.decision === 'keep';
    row.loading = true; row.error = ''; row.page++;
    const excluded = new Set([...reserved(idx), ...row.seen]);
    render();
    try {
      const found = await findImages(clone(row.original), { ...imageSearchOptions, imageScoringSession: session, deferImageScoring: true, limit: IMAGE_REVIEW_BATCH_SIZE, page: row.page, excludeUrls: [...excluded], signal: imageSearchOptions.signal ? AbortSignal.any([ctrl.signal, imageSearchOptions.signal]) : ctrl.signal });
      if (!active || rev !== row.revision || ctrl.signal.aborted) return;
      const list = Array.isArray(found) ? found : [], fresh = list.filter(i => safeImage(i?.url) && !ids(i).some(u => excluded.has(u)) && !conflict(idx, i)).map(clone), ready = fresh.find(i => !isPending(i));
      if (!ready && !list.some(isPending)) row.error = 'No different image found. Try another search or save without a new image.';
      else {
        row.candidates = [...row.candidates, ...fresh]; row.visibleCount = row.candidates.length;
        if (!kept && ready) row.proposal = clone(ready);
        row.automatic = !kept && canAutoSelectImage(row.candidates); if (!kept) row.explicit = false; if (row.automatic) row.decision = 'keep';
        for (const u of row.candidates.flatMap(ids)) row.seen.add(u);
      }
    } catch { if (active && rev === row.revision && !ctrl.signal.aborted) row.error = 'Images are unavailable right now. Your word can still be saved.'; }
    finally { if (active && rev === row.revision && !ctrl.signal.aborted) { row.loading = false; render(); watchRow(idx); } }
  }

  async function apply() {
    if (applying || !rows.length || rows.some(r => !allowSkipPending && r.decision === 'pending')) return;
    if (rows.some((r, i) => r.decision === 'keep' && conflict(i, r.proposal))) { applyError = 'Choose different images for meanings sharing the same photo.'; return render(); }
    rows.forEach(r => { r.unsubscribe?.(); r.controller?.abort(); r.revision++; r.loading = false; r.candidates = r.candidates.filter(i => !isPending(i)); });
    session.clear(); applying = true; applyError = ''; render();
    const result = rows.map(r => r.decision === 'keep' ? { ...clone(r.original), ...imageSelectionPatch({ ...r.proposal, url: safeImage(r.proposal.url), sourceUrl: safeLink(r.proposal.sourceUrl) }) } : clone(r.original));
    try {
      const feedback = [...rows.flatMap(r => r.rejections || []), ...rows.flatMap((r, i) => r.decision === 'keep' && r.explicit ? imageChoiceLabels(r.original, r.proposal, [...r.viewed].map(u => r.candidates.find(c => c.url === u)).filter(img => img && !conflict(i, img))) : [])];
      const applied = await onApply(result, { feedback });
      for (const l of feedback) if (!Array.isArray(applied?.appliedIds) || applied.appliedIds.includes(l.word.id)) void Promise.resolve().then(() => onFeedback(l.word, l.action, l.image, { preferredImage: l.preferredImage, decisionId: l.decisionId, feedbackReason: l.feedbackReason })).catch(() => {});
    } catch { if (active) applyError = 'The images could not be applied. Your review choices are still here. Try again.'; }
    finally { if (active) { applying = false; render(); } }
  }

  function selectImage(idx, ci) {
    const row = rows[idx], cand = row?.candidates[ci];
    if (!cand || isPending(cand) || conflict(idx, cand)) return;
    rememberVisible(idx); row.proposal = clone(cand); row.decision = 'keep'; row.explicit = true; row.error = '';
    row.visibleCount = Math.max(row.visibleCount, Math.ceil((ci + 1) / IMAGE_REVIEW_BATCH_SIZE) * IMAGE_REVIEW_BATCH_SIZE);
  }

  async function handleClick(e) {
    const btn = e.target.closest?.('[data-image-review-action]');
    if (!active || !btn || container.contains?.(btn) === false || btn.disabled || applying) return;
    const action = btn.dataset.imageReviewAction, idx = Number(btn.dataset.imageReviewIndex);
    if (action === 'cancel') { destroy(); return onCancel(); }
    if (action === 'apply') return apply();
    if (action === 'keep-all') { if (!rows.some(r => r.loading)) { rows.forEach((r, i) => { if (r.decision === 'pending') { r.decision = r.proposal && !conflict(i, r.proposal) ? 'keep' : 'skip'; r.explicit = r.decision === 'keep'; } }); render(); } return; }
    const row = rows[idx]; if (!row) return;
    if (action === 'next') return nextImage(idx);
    if ((action === 'wrong' || action === 'background') && row.proposal) {
      (row.rejections ||= []).push({ word: clone(row.original), action: 'wrong', image: clone(row.proposal), ...(action === 'background' ? { feedbackReason: 'background' } : {}) });
      row.candidates = row.candidates.filter(c => c.url !== row.proposal.url);
      row.proposal = row.candidates.find(i => !isPending(i)) || null; row.decision = 'pending'; row.explicit = false; row.automatic = false; return render();
    }
    if (action === 'skip') { row.unsubscribe?.(); row.controller?.abort(); row.revision++; row.loading = false; row.candidates = row.candidates.filter(i => !isPending(i)); row.decision = 'skip'; row.proposal = currentImage(row.original); row.explicit = false; row.error = ''; if (allowSkipPending && rows.length === 1) return apply(); }
    if (action === 'choose') selectImage(idx, Number(btn.dataset.imageReviewCandidate));
    if (action === 'keep' && row.proposal && !row.loading && !conflict(idx, row.proposal)) { rememberVisible(idx); row.decision = 'keep'; row.explicit = true; row.error = ''; }
    render();
  }

  function handleKeydown(e) {
    const btn = e.target.closest?.('[data-image-review-action="choose"]');
    if (!active || applying || !btn || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const idx = Number(btn.dataset.imageReviewIndex), choices = rows[idx]?.candidates.map((img, i) => !isPending(img) && !conflict(idx, img) ? i : -1).filter(i => i >= 0) || [];
    if (!choices.length) return;
    e.preventDefault();
    const cur = choices.indexOf(Number(btn.dataset.imageReviewCandidate)), dir = ['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : 1;
    const target = e.key === 'Home' ? choices[0] : e.key === 'End' ? choices.at(-1) : choices[(cur + dir + choices.length) % choices.length];
    selectImage(idx, target); render();
    container.querySelector?.(`[data-image-review-action="choose"][data-image-review-index="${idx}"][data-image-review-candidate="${target}"]`)?.focus?.({ preventScroll: true });
  }

  function watchRow(idx) {
    const row = rows[idx], job = row.candidates.find(isPending)?.ml.reviewJob;
    if (!job || row.decision === 'skip') return;
    row.unsubscribe?.();
    const rev = row.revision, prevUrls = new Set(row.candidates.filter(i => i.ml?.reviewJob === job).map(i => i.url));
    row.unsubscribe = session.subscribe(job, images => {
      if (!active || applying || row.revision !== rev || row.decision === 'skip') return;
      const rejected = new Set((row.rejections || []).map(l => l.image.url)), fresh = images.filter(i => !rejected.has(i.url) && safeImage(i.url)).map(clone);
      if (row.explicit && row.proposal && prevUrls.has(row.proposal.url) && !fresh.some(i => i.url === row.proposal.url)) fresh.push(row.proposal);
      row.candidates = [...row.candidates.filter(i => !prevUrls.has(i.url)), ...fresh];
      const rank = i => isPending(i) ? 3 : i.ml?.screening === 'not-scored' ? 2 : i.ml?.belowThreshold ? 1 : 0;
      row.candidates.sort((a, b) => rank(a) - rank(b) || (Number(b.ml?.score) || 0) - (Number(a.ml?.score) || 0));
      if (!row.explicit) { row.proposal = row.candidates.find(i => !isPending(i) && !conflict(idx, i)) || null; row.automatic = canAutoSelectImage(row.candidates.filter(i => !isPending(i))); row.decision = row.automatic ? 'keep' : 'pending'; }
      render();
    });
  }

  function destroy() {
    if (session !== suppliedSession) session.clear();
    if (!active) return; active = false;
    rows.forEach(r => { r.unsubscribe?.(); r.controller?.abort(); });
    container.removeEventListener('click', handleClick); container.removeEventListener('keydown', handleKeydown);
  }
  container.addEventListener('click', handleClick); container.addEventListener('keydown', handleKeydown);
  render(); rows.forEach((_, i) => watchRow(i));
  return { destroy };
}
