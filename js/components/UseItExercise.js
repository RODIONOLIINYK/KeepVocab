import { definitionForLearning } from '../services/learningDefinitions.js?v=18908';
import { evaluateUseItSentence } from '../services/useItEvaluation.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { browserSpeechRecognition, canRecordForGemini, createBrowserDictation, createSpeechRecorder, transcribeAudioBlob } from '../services/speechInput.js?v=18918';
import { escapeHtml } from '../utils/html.js';
import { bindClicks, focusPracticeInput, renderComboBadge, renderPracticeBurst, renderPracticeFrame } from './PracticeElements.js?v=18908';

export function mountUseItExercise(root, options) {
  let sentence = String(options.sentence || ''), result = options.result || null, dictation = null, checking = false, destroyed = false;
  const cancelSpeech = () => { const a = dictation; dictation = null; a?.abort.abort(); a?.recorder?.cancel(); };

  function render(focusInput = false) {
    if (destroyed) return;
    const { word } = options, canSpeak = canRecordForGemini() || Boolean(browserSpeechRecognition());
    const mascot = result ? (result.correct ? 'assets/keepvocab-sprig-celebrate.webp' : 'assets/keepvocab-sprout-mascot.webp') : 'assets/keepvocab-sprig-thinking.webp';
    const body = result
      ? `<aside class="practice-answer-tray ${result.correct ? 'correct' : 'incorrect'}"><div class="answer-feedback-card ${result.correct ? 'correct' : 'incorrect'}" role="status" aria-live="polite"><i class="fa-solid ${result.correct ? 'fa-check' : 'fa-pen'} answer-feedback-icon" aria-hidden="true"></i><div><strong>${result.correct ? 'Good use of the meaning' : 'One more adjustment'}</strong><span>${escapeHtml(result.feedback)}${result.improvedSentence ? `<br>More natural: “${escapeHtml(result.improvedSentence)}”` : ''}</span></div></div><div class="inline-actions"><button class="btn-green-solid" data-useit-next data-practice-continue>${escapeHtml(options.nextLabel || 'Next word')}</button><button class="status-pill offline" data-useit-retry>Edit sentence</button></div></aside>`
      : `<form data-useit-form><textarea data-useit-sentence rows="4" lang="en" autocapitalize="sentences" spellcheck="true" placeholder="Write a natural sentence…" aria-label="Your sentence">${escapeHtml(sentence)}</textarea><div class="use-it-actions">${canSpeak ? '<button type="button" class="status-pill offline" data-useit-speak><i class="fa-solid fa-microphone"></i> Speak instead</button>' : ''}<button class="btn-green-solid" data-useit-check>Check sentence</button></div><p data-useit-status role="status" aria-live="polite">${getGeminiSettings().enabled ? 'Gemini will check meaning, grammar, and naturalness.' : 'Your sentence will be saved locally. Connect Gemini for detailed feedback.'}</p></form>`;
    renderPracticeFrame(root, `<div class="use-it-stage"><div class="practice-sprig"><img src="${mascot}" alt="" aria-hidden="true">${result?.correct ? renderPracticeBurst() : ''}</div><h1>Use <strong>${escapeHtml(word.word)}</strong> in your own sentence.</h1>${renderComboBadge(options.getCombo?.())}<p class="use-it-definition">${escapeHtml(definitionForLearning(word))}</p>${word.usageNote ? `<p class="meaning-usage"><strong>When to use it:</strong> ${escapeHtml(word.usageNote)}</p>` : ''}${body}</div>`, { key: word.id, result: result ? (result.correct ? 'correct' : 'incorrect') : '' });

    const input = root.querySelector('[data-useit-sentence]'), speakBtn = root.querySelector('[data-useit-speak]'), checkBtn = root.querySelector('[data-useit-check]'), status = root.querySelector('[data-useit-status]');
    const setSpeak = (disabled, html, msg) => { speakBtn.disabled = disabled; if (html) speakBtn.innerHTML = html; status.textContent = msg; };

    root.querySelector('[data-useit-form]')?.addEventListener('submit', async e => {
      e.preventDefault();
      if (dictation || checking || !(sentence = input.value.trim())) return;
      checking = true; checkBtn.disabled = true; if (speakBtn) speakBtn.disabled = true; checkBtn.textContent = 'Checking…';
      result = await evaluateUseItSentence(word, sentence, options.evaluationOptions);
      if (!destroyed) { await options.onEvaluated?.(result, sentence); checking = false; render(); }
    });

    speakBtn?.addEventListener('click', async () => {
      if (dictation) {
        if (!dictation.recorder || dictation.stopping) return;
        dictation.stopping = true; setSpeak(true, '<i class="fa-solid fa-spinner fa-spin"></i> Transcribing…', 'Finishing your transcript…');
        return dictation.recorder.stop();
      }
      const useGemini = canRecordForGemini(), active = (dictation = { abort: new AbortController(), recorder: null, stopping: false });
      checkBtn.disabled = input.readOnly = true; setSpeak(true, null, 'Preparing microphone…');
      try {
        const recorder = useGemini ? await (options.speechSession?.createRecorder() ?? createSpeechRecorder()) : createBrowserDictation();
        if (dictation !== active) { recorder.result.catch(() => {}); return recorder.cancel(); }
        active.recorder = recorder; setSpeak(false, '<i class="fa-solid fa-stop"></i> Stop recording', 'Listening… Tap Stop recording when you’re done.');
        const captured = await recorder.result;
        if (dictation !== active) return;
        setSpeak(true, '<i class="fa-solid fa-spinner fa-spin"></i> Transcribing…', 'Finishing your transcript…');
        const { transcript, error } = useGemini ? { transcript: await transcribeAudioBlob(captured, { signal: active.abort.signal }), error: active.stopping ? '' : 'The microphone stopped.' } : captured;
        if (dictation !== active) return;
        if (!transcript) throw new Error(error || 'No speech was detected.');
        sentence = input.value = transcript;
        status.textContent = error ? `${error} Speech captured so far was added. You can edit it before checking.` : 'Speech added. Edit it if needed, then check the sentence.';
      } catch (err) { if (dictation === active) status.textContent = `${err.message} Try again or keep typing.`; }
      finally { if (dictation === active) { dictation = null; speakBtn.disabled = checkBtn.disabled = input.readOnly = false; speakBtn.innerHTML = '<i class="fa-solid fa-microphone"></i> Speak instead'; } }
    });

    bindClicks(root, { '[data-useit-retry]': () => { result = null; render(true); }, '[data-useit-next]': () => { cancelSpeech(); options.onNext?.(); } });
    focusPracticeInput(input, { allowTouch: focusInput });
  }

  render(options.focusInput === true);
  return { destroy() { if (!destroyed) { destroyed = true; cancelSpeech(); root.innerHTML = ''; } } };
}
