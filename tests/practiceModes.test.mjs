import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWordChoices, stableWordChoices } from '../js/services/wordSelection.js';
import { answerEncouragement, practiceProgress, renderAnswerFeedback, renderPracticeHeader } from '../js/components/PracticeElements.js';
import { getUnmatchedWords } from '../js/components/MatchSprintMode.js';


test('Choose Word removes duplicate labels/spellings, keeps target identity and stable order, and Match Sprint removes pairs', () => {
  const target = { id: 'target', word: 'gentle', definition: 'Kind and careful.' };
  const defChoices = buildWordChoices(target, [target, { id: 'duplicate', word: 'tender', definition: 'Kind and careful.' }, { id: 'different', word: 'vivid', definition: 'Bright and clear.' }], 4, 'definition');
  assert.deepEqual([defChoices.length, defChoices.some(c => c.id === target.id), new Set(defChoices.map(c => c.definition)).size], [2, true, 2]);

  const bank = { id: '1', word: 'bank', definition: 'A financial institution.' };
  const wordChoices = buildWordChoices(bank, [bank, { id: '2', word: 'bank', definition: 'Land beside a river.' }, { id: '3', word: 'river' }, { id: '4', word: 'money' }, { id: '5', word: 'branch' }, { id: '6', word: 'loan' }]);
  assert.deepEqual([wordChoices.some(c => c.id === bank.id), wordChoices.length, new Set(wordChoices.map(c => c.word.toLowerCase())).size], [true, 4, wordChoices.length]);

  const words = [bank, { id: '2', word: 'river' }, { id: '3', word: 'money' }, { id: '4', word: 'branch' }];
  const state = { targetId: null, options: [] }, before = stableWordChoices(state, words[0], words), after = stableWordChoices(state, words[0], [...words].reverse());
  assert.strictEqual(after, before);
  assert.deepEqual(after.map(i => i.id), before.map(i => i.id));

  const dupDist = buildWordChoices({ id: '1', word: 'ephemeral' }, [{ id: '1', word: 'ephemeral' }, { id: '2', word: 'bank', definition: 'Financial institution.' }, { id: '3', word: 'bank', definition: 'River edge.' }, { id: '4', word: 'serendipity' }]);
  assert.equal(new Set(dupDist.map(c => c.word.toLowerCase())).size, dupDist.length);

  const matched = new Set(['beta']);
  assert.deepEqual([
    getUnmatchedWords([{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }], matched).map(i => i.id),
    getUnmatchedWords([{ id: 'gamma' }, { id: 'alpha' }, { id: 'beta' }], matched).map(i => i.id)
  ], [['alpha', 'gamma'], ['gamma', 'alpha']]);
});

test('practice progress, milestones, task encouragement, answer feedback', async () => {
  assert.deepEqual(practiceProgress({ current: 2, total: 8, score: 2 }), { completed: 2, percent: 25, status: '2 correct' });
  assert.deepEqual(practiceProgress({ current: 2, total: 8, score: 2, answered: true }), { completed: 3, percent: 38, status: '2 correct' });
  const header = renderPracticeHeader({ exitId: 'exit', current: 2, total: 8, score: 2, answered: true });
  assert.match(header, /aria-valuenow="3"/); assert.match(header, /width:38%/);
  assert.equal((header.match(/<button/g) || []).length, 1);

  assert.deepEqual([
    practiceProgress({ current: 3, total: 8, answered: false }).status,
    practiceProgress({ current: 3, total: 8, answered: true }).status,
    practiceProgress({ current: 4, total: 8, answered: true, score: 3 }).status,
    practiceProgress({ current: 6, total: 8, answered: true }).status,
    practiceProgress({ current: 7, total: 8, answered: true, score: 4 }).status,
    practiceProgress({ current: 0, total: 2, answered: true, score: 1 }).status,
    practiceProgress({ total: 0 }).percent
  ], ['0 correct', 'Halfway through', '3 correct', 'One exercise left', '4 correct', '1 correct', 0]);

  assert.deepEqual([
    answerEncouragement({ correct: true }),
    answerEncouragement({ correct: true, recallType: 'free-recall' }),
    answerEncouragement({ correct: true, recallType: 'free-recall', hintsUsed: 1 }),
    answerEncouragement({ correct: true, recallType: 'context' }),
    answerEncouragement({ correct: false })
  ], ['You matched the meaning', 'Recalled without a hint', 'Correct — with a hint', 'You found the right fit', 'Not quite']);

  assert.doesNotMatch(renderAnswerFeedback({ answered: false }), /<button|answer-feedback-card/);
  const fb = renderAnswerFeedback({ answered: true, correct: false, answer: '<test>', nextId: 'next', nextLabel: 'Next question' });
  assert.match(fb, /&lt;test&gt;/); assert.equal((fb.match(/<button/g) || []).length, 1);
  assert.match(fb, /id="next">Next question/); assert.doesNotMatch(fb, /disabled|success-burst|completion-streak/);

});
