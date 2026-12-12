import { generateGeminiParts, getGeminiSettings } from './geminiSettings.js?v=18908';
import { blobToBase64 } from '../utils/base64.js?v=18908';

export { blobToBase64 };
export const browserSpeechRecognition = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
export const canRecordForGemini = (storage = globalThis.localStorage) => Boolean(getGeminiSettings(storage).enabled && globalThis.navigator?.mediaDevices?.getUserMedia && globalThis.MediaRecorder);

export function createBrowserDictation() {
  const recognition = Object.assign(new (browserSpeechRecognition())(), { lang: 'en-US', continuous: true, interimResults: true });
  const segments = [];
  let latest = '', listening = false, stopping = false, completed = false, restartTimer, finish;
  const result = new Promise(resolve => { finish = resolve; });
  const complete = (error = '') => { if (!completed) { completed = stopping = true; globalThis.clearTimeout(restartTimer); finish({ transcript: [...segments, latest].filter(Boolean).join(' '), error }); } };
  const start = () => { listening = true; recognition.start(); };
  recognition.addEventListener('result', e => { latest = Array.from(e.results, p => p[0].transcript.trim()).filter(Boolean).join(' '); });
  recognition.addEventListener('error', e => { if (!completed && e.error !== 'no-speech') { complete(`Speech recognition stopped (${e.error || 'unavailable'}).`); if (listening) recognition.abort(); } });
  recognition.addEventListener('end', () => {
    listening = false; if (stopping) return complete();
    if (latest) { segments.push(latest); latest = ''; }
    restartTimer = globalThis.setTimeout(() => { try { start(); } catch { complete('Speech recognition could not restart.'); } }, 100);
  });
  start();
  return { result, stop: () => { stopping = true; globalThis.clearTimeout(restartTimer); if (listening) recognition.stop(); else complete(); }, cancel: () => { complete(); if (listening) recognition.abort(); } };
}

export async function transcribeAudioBlob(blob, options = {}) {
  if (!blob?.size) throw new Error('No speech was recorded.');
  const transcript = await generateGeminiParts([
    { inlineData: { mimeType: String(blob.type || 'audio/webm').split(';')[0], data: await blobToBase64(blob) } },
    { text: 'Transcribe the entire English recording verbatim, including speech after pauses. Return only the spoken words with normal punctuation.' }
  ], { maxOutputTokens: 4096, ...options });
  const clean = String(transcript || '').trim().replace(/^['“"]|['”"]$/g, '');
  if (!clean) throw new Error('No speech was detected. Try again or keep typing.');
  return clean;
}

export async function createSpeechRecorder(options = {}) {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) throw new Error('Audio recording is unavailable on this device.');
  const stream = options.stream || await globalThis.navigator.mediaDevices.getUserMedia({ audio: true });
  const stopTracks = () => { if (options.stopTracksOnFinish ?? !options.stream) stream.getTracks().forEach(t => t.stop()); };
  const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(t => globalThis.MediaRecorder.isTypeSupported?.(t)) || '';
  const chunks = [];
  let recorder, settled = false, resolveResult, rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  try {
    recorder = new globalThis.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder.addEventListener('dataavailable', e => { if (e.data?.size) chunks.push(e.data); });
    recorder.addEventListener('error', e => { if (!settled) { settled = true; stopTracks(); rejectResult(new Error(e.error?.message || 'Audio recording failed.')); } });
    recorder.addEventListener('stop', () => { if (!settled) { settled = true; stopTracks(); resolveResult(new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' })); } });
    recorder.start();
  } catch (error) { stopTracks(); throw error; }
  return { result, stop: () => { if (recorder.state !== 'inactive') recorder.stop(); return result; }, cancel: () => { stopTracks(); if (recorder.state !== 'inactive') recorder.stop(); } };
}

export function createSpeechRecordingSession(options = {}) {
  let stream = null, streamPromise = null, permissionPromise = null, closed = false;
  const setTracks = (s, on) => { for (const t of s?.getAudioTracks?.() || []) t.enabled = on; };
  const ensureOpen = () => { if (closed) throw new Error('This speaking session has ended.'); };
  const acquireStream = async () => {
    ensureOpen();
    if (options.requestPermission && !(await (permissionPromise ||= Promise.resolve(options.requestPermission())))) {
      throw new Error('Microphone access is off. Enable KeepVocab in System Settings → Privacy & Security → Microphone, then restart the app.');
    }
    ensureOpen();
    if (stream?.getAudioTracks?.().some(t => t.readyState === 'live')) return stream;
    return (streamPromise ||= globalThis.navigator.mediaDevices.getUserMedia({ audio: true }).then(next => {
      if (closed) { next.getTracks().forEach(t => t.stop()); throw new Error('This speaking session has ended.'); }
      return (stream = next);
    }).finally(() => { streamPromise = null; }));
  };
  return {
    async prepare() { setTracks(await acquireStream(), false); },
    async createRecorder() {
      const shared = await acquireStream(); ensureOpen();
      const pause = () => setTracks(shared, false);
      setTracks(shared, true);
      let recorder;
      try { recorder = await createSpeechRecorder({ stream: shared, stopTracksOnFinish: false }); } catch (error) { pause(); throw error; }
      const pausedResult = recorder.result.then(v => (pause(), v), e => { pause(); throw e; });
      return { result: pausedResult, stop: () => (recorder.stop(), pausedResult), cancel: () => { recorder.cancel(); pause(); } };
    },
    close() { closed = true; stream?.getTracks?.().forEach(t => t.stop()); stream = null; }
  };
}
