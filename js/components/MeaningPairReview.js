import { allEntrySenses, originalSenses, areSensesNearDuplicate } from '../services/learningDefinitions.js?v=18908';
import { recordMeaningJudgment, meaningPairKey } from '../services/localSenseGrouping.js';
import { meaningWords, countMatchingMeaningWords } from '../services/meaningText.js';
import { el } from '../utils/html.js';

export function mountMeaningPairReview(container, entry, { onChange = () => {}, sessionRecords = [] } = {}) {
  container.replaceChildren();
  const senses = allEntrySenses(entry).flatMap(originalSenses);
  if (senses.length < 2) return { destroy() {} };
  const sims = new Map(entry.meaningReviewScores || []), eqScores = new Map(entry.meaningEquivalenceScores || []);
  let active = true, pairs = [], pos = 0;
  const panel = el('div', { className: 'meaning-pair-review', hidden: true });
  const msg = text => panel.replaceChildren(el('p', { text }));
  const render = () => {
    if (pos >= pairs.length) return msg('No more meaning pairs to review. Your changes apply to this lookup.');
    const [a, b] = pairs[pos], status = el('p', { role: 'status' });
    const btns = [['Same meaning', true], ['Different meanings', false], ['Skip', null]].map(([text, decision]) => el('button', {
      type: 'button', className: 'status-pill offline', text, onClick: async () => {
        if (decision === null) { pos++; return render(); }
        panel.querySelectorAll('button').forEach(btn => { btn.disabled = true; }); status.textContent = 'Updating meanings…';
        try {
          const key = meaningPairKey(entry.word, a.partOfSpeech, a.sourceDefinition || a.definition, b.sourceDefinition || b.definition);
          const { record } = await recordMeaningJudgment(entry.word, a, b, decision, { modelTag: entry.meaningEquivalenceModel, modelScore: eqScores.get(key) });
          if (active) { await onChange(record); if (active) { pos++; render(); } }
        } catch (err) { if (active) { status.textContent = err.message || 'Could not update these meanings.'; panel.querySelectorAll('button').forEach(btn => { btn.disabled = false; }); } }
      }
    }));
    panel.replaceChildren(el('p', { text: 'Do these definitions express the same exact meaning? Shared subject matter is not enough.' }), el('p', { text: a.sourceDefinition || a.definition }), el('p', { text: b.sourceDefinition || b.definition }), ...btns, status);
  };
  const opener = el('button', { type: 'button', className: 'meaning-review-link', text: 'Review similar meanings', 'aria-expanded': 'false', onClick: async () => {
    panel.hidden = !panel.hidden; opener.setAttribute('aria-expanded', String(!panel.hidden));
    if (panel.hidden || pairs.length) return;
    msg('Finding close meaning pairs…');
    try {
      const records = typeof sessionRecords === 'function' ? sessionRecords() : sessionRecords;
      if (!active) return;
      const seen = new Set(records.map(r => r.key)), wordLower = String(entry.word || '').toLowerCase();
      const twins = records.filter(r => r.word === wordLower && r.definitionA && r.definitionB)
        .map(r => ({ partOfSpeech: r.partOfSpeech, a: { word: entry.word, partOfSpeech: r.partOfSpeech, definition: r.definitionA }, b: { word: entry.word, partOfSpeech: r.partOfSpeech, definition: r.definitionB } }))
        .filter(r => !areSensesNearDuplicate(r.a, r.b));
      const hasTwin = (l, r) => twins.some(t => t.partOfSpeech === l.partOfSpeech && ((areSensesNearDuplicate(l, t.a) && areSensesNearDuplicate(r, t.b)) || (areSensesNearDuplicate(l, t.b) && areSensesNearDuplicate(r, t.a))));
      const tokens = senses.map(s => meaningWords(s.sourceDefinition || s.definition)), cands = [];
      for (let i = 0; i < senses.length; i++) for (let j = i + 1; j < senses.length; j++) {
        const l = senses[i], r = senses[j], lw = { ...l, word: entry.word }, rw = { ...r, word: entry.word };
        const key = meaningPairKey(entry.word, l.partOfSpeech, l.sourceDefinition || l.definition, r.sourceDefinition || r.definition);
        if (l.partOfSpeech !== r.partOfSpeech || seen.has(key) || areSensesNearDuplicate(lw, rw) || hasTwin(lw, rw)) continue;
        cands.push({ pair: [l, r], sim: sims.get(key) ?? -1, matches: countMatchingMeaningWords(tokens[i], tokens[j]) });
      }
      pairs = cands.sort((x, y) => y.sim - x.sim || y.matches - x.matches).slice(0, 12).map(p => p.pair); render();
    } catch { if (active) msg('Meaning review is unavailable. You can still choose and save dictionary definitions.'); }
  } });
  container.append(opener, panel);
  return { destroy() { active = false; } };
}
