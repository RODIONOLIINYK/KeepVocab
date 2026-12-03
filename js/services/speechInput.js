import { generateGeminiParts, getGeminiSettings } from './geminiSettings.js?v=18908';
import { blobToBase64 } from '../utils/base64.js?v=18908';

export { blobToBase64 };

export function canRecordForGemini(storage = globalThis.localStorage) {
  return Boolean(getGeminiSettings(storage).enabled
    && globalThis.navigator?.mediaDevices?.getUserMedia
    && globalThis.MediaRecorder);
}

export function browserSpeechRecognition() {
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
}

export function createBrowserDictation() {
  const Recognition = browserSpeechRecognition();
  const recognition = new Recognition();
  recognition.lang = 'en-US';
  recognition.continuous = true;
  recognition.interimResults = true;

  const segments = [];
  let latest = '';
  let listening = false;
  let stopping = false;
  let completed = false;
  let restartTimer;
  let finish;
  const result = new Promise(resolve => { finish = resolve; });

  function complete(error = '') {
    if (completed) return;
    completed = true;
    stopping = true;
    globalThis.clearTimeout(restartTimer);
    finish({ transcript: [...segments, latest].filter(Boolean).join(' '), error });
  }

  recognition.addEventListener('result', event => {
    // Each event contains the whole current pass, including revisions to
    // interim words. Rebuild that pass so final results aren't added twice.
    latest = Array.from(event.results, phrase => phrase[0].transcript.trim()).filter(Boolean).join(' ');
  });
  recognition.addEventListener('error', event => {
    if (completed || event.error === 'no-speech') return;
    complete(`Speech recognition stopped (${event.error || 'unavailable'}).`);
    if (listening) recognition.abort();
  });
  recognition.addEventListener('end', () => {
    listening = false;
    if (stopping) {
      complete();
      return;
    }
    if (latest) segments.push(latest);
    latest = '';
    restartTimer = globalThis.setTimeout(() => {
      try {
        start();
      } catch {
        complete('Speech recognition could not restart.');
      }
    }, 100);
  });

  function start() {
    listening = true;
    recognition.start();
  }

  start();
  return {
    result,
    stop() {
      stopping = true;
      globalThis.clearTimeout(restartTimer);
      if (listening) recognition.stop();
      else complete();
    },
    cancel() {
      complete();
      if (listening) recognition.abort();
    }
  };
}

export async function transcribeAudioBlob(blob, options = {}) {
  if (!blob?.size) throw new Error('No speech was recorded.');
  const mimeType = String(blob.type || 'audio/webm').split(';')[0];
  const data = await blobToBase64(blob);
  const transcript = await generateGeminiParts([
    { inlineData: { mimeType, data } },
    { text: 'Transcribe the entire English recording verbatim, including speech after pauses. Return only the spoken words with normal punctuation.' }
  ], { maxOutputTokens: 4096, ...options });
  const clean = String(transcript || '').trim().replace(/^['“"]|['”"]$/g, '');
  if (!clean) throw new Error('No speech was detected. Try again or keep typing.');
  return clean;
}

export async function createSpeechRecorder(options = {}) {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
    throw new Error('Audio recording is unavailable on this device.');
  }
  const stream = options.stream || await globalThis.navigator.mediaDevices.getUserMedia({ audio: true });
  const stopTracksOnFinish = options.stopTracksOnFinish ?? !options.stream;
  const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  const mimeType = preferredTypes.find(type => globalThis.MediaRecorder.isTypeSupported?.(type)) || '';
  const stopTracks = () => {
    if (stopTracksOnFinish) stream.getTracks().forEach(track => track.stop());
  };
  let recorder;
  try {
    recorder = new globalThis.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch (error) {
    stopTracks();
    throw error;
  }
  const chunks = [];
  let settled = false;
  let resolveResult;
  let rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  recorder.addEventListener('dataavailable', event => { if (event.data?.size) chunks.push(event.data); });
  recorder.addEventListener('error', event => {
    if (settled) return;
    settled = true;
    stopTracks();
    rejectResult(new Error(event.error?.message || 'Audio recording failed.'));
  });
  recorder.addEventListener('stop', () => {
    if (settled) return;
    settled = true;
    stopTracks();
    resolveResult(new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' }));
  });
  try {
    recorder.start();
  } catch (error) {
    stopTracks();
    throw error;
  }
  return {
    result,
    stop() { if (recorder.state !== 'inactive') recorder.stop(); return result; },
    cancel() {
      stopTracks();
      if (recorder.state !== 'inactive') recorder.stop();
    }
  };
}

export function createSpeechRecordingSession(options = {}) {
  let stream = null;
  let streamPromise = null;
  let permissionPromise = null;
  let closed = false;

  // getUserMedia is the single permission authority. Calling Electron's native
  // preflight as well caused macOS to surface the same consent flow twice.
  const requestPermission = options.requestPermission;

  const ensurePermission = async () => {
    if (!requestPermission) return true;
    if (!permissionPromise) permissionPromise = Promise.resolve(requestPermission());
    const granted = await permissionPromise;
    if (!granted) throw new Error('Microphone access is off. Enable KeepVocab in System Settings → Privacy & Security → Microphone, then restart the app.');
    return true;
  };

  const acquireStream = async () => {
    if (closed) throw new Error('This speaking session has ended.');
    await ensurePermission();
    if (closed) throw new Error('This speaking session has ended.');
    const active = stream?.getAudioTracks?.().some(track => track.readyState === 'live');
    if (active) return stream;
    if (!streamPromise) {
      streamPromise = globalThis.navigator.mediaDevices.getUserMedia({ audio: true })
        .then(nextStream => {
          if (closed) {
            nextStream.getTracks().forEach(track => track.stop());
            throw new Error('This speaking session has ended.');
          }
          stream = nextStream;
          return nextStream;
        })
        .finally(() => { streamPromise = null; });
    }
    return streamPromise;
  };

  return {
    async prepare() {
      const sharedStream = await acquireStream();
      for (const track of sharedStream.getAudioTracks?.() || []) track.enabled = false;
    },
    async createRecorder() {
      const sharedStream = await acquireStream();
      if (closed) throw new Error('This speaking session has ended.');
      const tracks = sharedStream.getAudioTracks?.() || [];
      const pauseTracks = () => {
        for (const track of tracks) track.enabled = false;
      };
      for (const track of tracks) track.enabled = true;
      let recorder;
      try {
        recorder = await createSpeechRecorder({ stream: sharedStream, stopTracksOnFinish: false });
      } catch (error) {
        pauseTracks();
        throw error;
      }
      const pausedResult = recorder.result.then(
        value => { pauseTracks(); return value; },
        error => { pauseTracks(); throw error; }
      );
      return {
        result: pausedResult,
        stop() { recorder.stop(); return pausedResult; },
        cancel() { recorder.cancel(); pauseTracks(); }
      };
    },
    close() {
      closed = true;
      for (const track of stream?.getTracks?.() || []) track.stop();
      stream = null;
    }
  };
}
