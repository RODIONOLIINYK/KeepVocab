import { definitionForLearning } from '../services/learningDefinitions.js?v=18908';
import { evaluateUseItSentence } from '../services/useItEvaluation.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { browserSpeechRecognition, canRecordForGemini, createBrowserDictation, createSpeechRecorder, transcribeAudioBlob } from '../services/speechInput.js?v=18918';
import { escapeHtml } from '../utils/html.js';
import { focusPracticeInput, renderPracticeFrame, renderPracticeBurst, renderComboBadge } from './PracticeElements.js?v=18908';

export function mountUseItExercise(root, options) {
  let sentence = String(options.sentence || '');
  let result = options.result || null;
  let dictation = null;
  let checking = false;
  let destroyed = false;

  function cancelSpeechInput() {
    const active = dictation;
    dictation = null;
    active?.abort.abort();
    active?.recorder?.cancel();
  }

  function render(focusInput = false) {
    if (destroyed) return;
    const word = options.word;
    const canSpeak = canRecordForGemini() || Boolean(browserSpeechRecognition());
    renderPracticeFrame(root, `<div class="use-it-stage"><div class="practice-sprig"><img src="${result ? (result.correct ? 'assets/keepvocab-sprig-celebrate.webp' : 'assets/keepvocab-sprout-mascot.webp') : 'assets/keepvocab-sprig-thinking.webp'}" alt="" aria-hidden="true">${result?.correct ? renderPracticeBurst() : ''}</div><h1>Use <strong>${escapeHtml(word.word)}</strong> in your own sentence.</h1>${renderComboBadge(options.getCombo?.())}<p class="use-it-definition">${escapeHtml(definitionForLearning(word))}</p>${word.usageNote ? `<p class="meaning-usage"><strong>When to use it:</strong> ${escapeHtml(word.usageNote)}</p>` : ''}
      ${result ? `<aside class="practice-answer-tray ${result.correct ? 'correct' : 'incorrect'}"><div class="answer-feedback-card ${result.correct ? 'correct' : 'incorrect'}" role="status" aria-live="polite"><i class="fa-solid ${result.correct ? 'fa-check' : 'fa-pen'} answer-feedback-icon" aria-hidden="true"></i><div><strong>${result.correct ? 'Good use of the meaning' : 'One more adjustment'}</strong><span>${escapeHtml(result.feedback)}${result.improvedSentence ? `<br>More natural: “${escapeHtml(result.improvedSentence)}”` : ''}</span></div></div><div class="inline-actions"><button class="btn-green-solid" data-useit-next data-practice-continue>${escapeHtml(options.nextLabel || 'Next word')}</button><button class="status-pill offline" data-useit-retry>Edit sentence</button></div></aside>` : `<form data-useit-form><textarea data-useit-sentence rows="4" lang="en" autocapitalize="sentences" spellcheck="true" placeholder="Write a natural sentence…" aria-label="Your sentence">${escapeHtml(sentence)}</textarea><div class="use-it-actions">${canSpeak ? '<button type="button" class="status-pill offline" data-useit-speak><i class="fa-solid fa-microphone"></i> Speak instead</button>' : ''}<button class="btn-green-solid" data-useit-check>Check sentence</button></div><p data-useit-status role="status" aria-live="polite">${getGeminiSettings().enabled ? 'Gemini will check meaning, grammar, and naturalness.' : 'Your sentence will be saved locally. Connect Gemini for detailed feedback.'}</p></form>`}</div>`, { key: word.id, result: result ? (result.correct ? 'correct' : 'incorrect') : '' });

    const input = root.querySelector('[data-useit-sentence]');
    const speakButton = root.querySelector('[data-useit-speak]');
    const checkButton = root.querySelector('[data-useit-check]');
    const status = root.querySelector('[data-useit-status]');
    root.querySelector('[data-useit-form]')?.addEventListener('submit', async event => {
      event.preventDefault();
      if (dictation || checking) return;
      sentence = input.value.trim();
      if (!sentence) return;
      checking = true;
      checkButton.disabled = true;
      if (speakButton) speakButton.disabled = true;
      checkButton.textContent = 'Checking…';
      result = await evaluateUseItSentence(word, sentence, options.evaluationOptions);
      if (destroyed) return;
      await options.onEvaluated?.(result, sentence);
      checking = false;
      render();
    });

    speakButton?.addEventListener('click', async () => {
      if (dictation) {
        if (!dictation.recorder || dictation.stopping) return;
        dictation.stopping = true;
        speakButton.disabled = true;
        speakButton.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Transcribing…';
        status.textContent = 'Finishing your transcript…';
        dictation.recorder.stop();
        return;
      }

      const useGemini = canRecordForGemini();
      const active = { abort: new AbortController(), recorder: null, stopping: false };
      dictation = active;
      speakButton.disabled = true;
      checkButton.disabled = true;
      input.readOnly = true;
      status.textContent = 'Preparing microphone…';
      try {
        const recorder = useGemini
          ? await (options.speechSession?.createRecorder() ?? createSpeechRecorder())
          : createBrowserDictation();
        if (dictation !== active) {
          recorder.result.catch(() => {});
          recorder.cancel();
          return;
        }
        active.recorder = recorder;
        speakButton.disabled = false;
        speakButton.innerHTML = '<i class="fa-solid fa-stop"></i> Stop recording';
        status.textContent = 'Listening… Tap Stop recording when you’re done.';

        const captured = await recorder.result;
        if (dictation !== active) return;
        speakButton.disabled = true;
        speakButton.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Transcribing…';
        status.textContent = 'Finishing your transcript…';
        const { transcript, error } = useGemini
          ? { transcript: await transcribeAudioBlob(captured, { signal: active.abort.signal }),
              error: active.stopping ? '' : 'The microphone stopped.' }
          : captured;
        if (dictation !== active) return;
        if (!transcript) throw new Error(error || 'No speech was detected.');
        sentence = transcript;
        input.value = transcript;
        status.textContent = error
          ? `${error} Speech captured so far was added. You can edit it before checking.`
          : 'Speech added. Edit it if needed, then check the sentence.';
      } catch (error) {
        if (dictation === active) status.textContent = `${error.message} Try again or keep typing.`;
      } finally {
        if (dictation === active) {
          dictation = null;
          speakButton.disabled = false;
          speakButton.innerHTML = '<i class="fa-solid fa-microphone"></i> Speak instead';
          checkButton.disabled = false;
          input.readOnly = false;
        }
      }
    });

    root.querySelector('[data-useit-retry]')?.addEventListener('click', () => { result = null; render(true); });
    root.querySelector('[data-useit-next]')?.addEventListener('click', () => { cancelSpeechInput(); options.onNext?.(); });
    focusPracticeInput(root.querySelector('[data-useit-sentence]'), { allowTouch: focusInput });
  }

  render(options.focusInput === true);
  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelSpeechInput();
      root.innerHTML = '';
    }
  };
}
