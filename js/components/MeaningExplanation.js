import { escapeHtml } from '../utils/html.js';
import { exampleForLearning, meaningSupportFor } from '../services/learningDefinitions.js?v=18908';

const PATCH_KEYS = ['definition', 'sourceDefinition', 'sourceDefinitions', 'sourceFingerprint', 'usageNote', 'example', 'exampleSourceUrl', 'exampleAttribution', 'exampleLicense', 'explanationSource', 'explanationModel', 'explanationVersion', 'meaningSupport'];

export function renderMeaningExplanation(word, { showSource = true, showSupport = true, showUsage = true } = {}) {
  const source = String(word.sourceDefinition || ''), support = showSupport ? meaningSupportFor(word) : null;
  return `<p class="meaning-definition">${escapeHtml(word.definition)}</p>${showUsage && word.usageNote ? `<p class="meaning-usage"><strong>When to use it:</strong> ${escapeHtml(word.usageNote)}</p>` : ''}${support ? `<details class="meaning-support"><summary>How the example uses this meaning</summary><p>${escapeHtml(support.exampleExplanation)}</p>${support.contrast ? `<p>${escapeHtml(support.contrast)}</p>` : ''}</details>` : ''}${showSource && source && source !== word.definition ? `<details class="dictionary-source"><summary>Dictionary source</summary><p>${escapeHtml(source)}</p></details>` : ''}`;
}

export function reviewedExplanationPatch(original, candidate) {
  if (!candidate?.definition?.trim() || !exampleForLearning(candidate)) throw new Error('This explanation needs a clear meaning and a modern example before it can be applied.');
  if (candidate.word !== original.word || candidate.partOfSpeech !== original.partOfSpeech || candidate.sourceDefinition !== (original.sourceDefinition || original.definition)) throw new Error('The suggested explanation does not match this saved meaning.');
  return Object.fromEntries(PATCH_KEYS.map(k => [k, candidate[k] ?? (k === 'sourceDefinitions' ? [] : k === 'meaningSupport' ? null : '')]));
}

export function applyReviewedExplanations(persistence, drafts) {
  let applied = 0, skipped = 0;
  for (const d of drafts.filter(i => i.selected && i.candidate)) {
    const cur = persistence.getWords().find(w => w.id === d.original.id);
    if (!cur || ['word', 'partOfSpeech', 'definition', 'example', 'usageNote'].some(k => (cur[k] || '') !== (d.original[k] || '')) || (cur.sourceDefinition || cur.definition) !== (d.original.sourceDefinition || d.original.definition)) { skipped += 1; continue; }
    persistence.updateWord(cur.id, reviewedExplanationPatch(d.original, d.candidate)); applied += 1;
  }
  return { applied, skipped };
}

const proposalBody = c => {
  const s = meaningSupportFor(c);
  return `${renderMeaningExplanation(c, { showSource: false, showSupport: false, showUsage: false })}${s ? `<p class="meaning-situation"><strong>Picture this</strong>${escapeHtml(s.situation)}</p>` : ''}<blockquote>“${escapeHtml(exampleForLearning(c))}”</blockquote>${s ? `<p class="meaning-example-explained"><strong>Why it fits</strong>${escapeHtml(s.exampleExplanation)}</p>` : ''}${c.usageNote || s?.contrast ? `<details class="meaning-support"><summary>Usage and related words</summary>${c.usageNote ? `<p>${escapeHtml(c.usageNote)}</p>` : ''}${s?.contrast ? `<p>${escapeHtml(s.contrast)}</p>` : ''}</details>` : ''}`;
};

export const renderInlineExplanation = (draft, question = '') => !draft?.candidate ? '' : `<section class="meaning-help" data-explanation-preview="${escapeHtml(draft.original.id)}" aria-label="Meaning in practice"><div class="meaning-help-heading"><strong>Meaning in practice</strong><button type="button" data-dismiss-explanation="${escapeHtml(draft.original.id)}" aria-label="Close meaning guide">×</button></div>${proposalBody(draft.candidate)}${!draft.alreadySaved ? `<div class="inline-actions"><button class="btn-green-solid" data-use-explanation="${escapeHtml(draft.original.id)}">Use this explanation</button></div>` : ''}<label class="meaning-followup">Still unclear?<input data-explanation-question="${escapeHtml(draft.original.id)}" value="${escapeHtml(question)}" maxlength="500" placeholder="Ask about this meaning"></label><button class="status-pill offline" data-refine-explanation="${escapeHtml(draft.original.id)}">Explain my question</button></section>`;

export function renderExplanationReview(drafts) {
  const proposals = drafts.filter(d => d.candidate);
  return proposals.length ? `<section class="spec-card explanation-review" aria-labelledby="explanation-review-heading"><div class="card-header-bar"><div><h2 id="explanation-review-heading">Suggested meanings</h2><p>Check each example, then save the explanations that help.</p></div></div><div class="explanation-review-grid">${proposals.map(d => `<article><h3>${escapeHtml(d.original.word)}</h3><label class="explanation-approve"><input type="checkbox" data-approve-explanation="${drafts.indexOf(d)}" ${d.selected ? 'checked' : ''}> Use this explanation</label>${proposalBody(d.candidate)}<details><summary>Current wording</summary><p>${escapeHtml(d.original.definition)}</p></details></article>`).join('')}</div><div class="inline-actions"><button class="btn-green-solid" id="apply-explanation-review">Save selected meanings</button><button class="status-pill offline" id="cancel-explanation-review">Dismiss</button></div><p id="explanation-review-status" role="status" aria-live="polite"></p></section>` : '';
}
