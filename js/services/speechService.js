// Shared pronunciation service: recorded dictionary audio, Android native TTS, then browser Web Speech.
let activePlayback = null, nativeSpeakTimer = null, speechRequest = 0, speakingNow = false;
const speechListeners = new Set(), preloadedUrls = new Set();

const NOVELTY_VOICE = /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|eddy|flo|fred|good news|grandma|grandpa|jester|junior|kathy|organ|ralph|reed|rocko|sandy|shelley|superstar|trinoids|whisper|wobble|zarvox|espeak|compact|robot)\b/i;
const PREMIUM_VOICE = /\b(natural|premium|enhanced|neural|siri|online)\b|google\s+(us|uk)\s+english/i;
const QUALITY_VOICE = /\b(samantha|alex|ava|allison|zoe|nicky|aaron|evan|nathan|susan|tom|victoria|daniel|karen|moira|tessa|serena|kate|oliver|martha|arthur|aria|jenny|guy|christopher|michelle|steffan|lesya)\b/i;
const browserWindow = () => (typeof window === 'undefined' ? null : window);

function emitSpeechState(speaking, detail = {}) {
  const next = Boolean(speaking);
  if (next === speakingNow && !next) return;
  speakingNow = next;
  const payload = { speaking: next, ...detail };
  for (const listener of [...speechListeners]) { try { listener(payload); } catch {} }
  if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') globalThis.dispatchEvent(new CustomEvent('keepvocab:speech-state', { detail: payload }));
}

export const isSpeechActive = () => speakingNow;
export const onSpeechStateChange = fn => (typeof fn !== 'function' ? () => {} : (speechListeners.add(fn), () => speechListeners.delete(fn)));
export const preloadSpeechVoices = () => browserWindow()?.speechSynthesis?.getVoices?.() || [];

export function preloadAudioUrl(url) {
  const cleanUrl = String(url || '').trim(), win = browserWindow();
  if (!cleanUrl || preloadedUrls.has(cleanUrl) || typeof win?.Audio !== 'function') return false;
  try {
    const audio = new win.Audio(cleanUrl);
    audio.preload = 'auto'; audio.load?.(); preloadedUrls.add(cleanUrl);
    if (preloadedUrls.size > 40) preloadedUrls.delete(preloadedUrls.values().next().value);
    return true;
  } catch { return false; }
}

const scoreVoice = (voice, req, base) => {
  const vLang = String(voice?.lang || '').toLowerCase().replace('_', '-'), name = String(voice?.name || ''), exact = vLang === req;
  if (!exact && vLang !== base && !vLang.startsWith(`${base}-`)) return -Infinity;
  return (exact ? 30 : 0) + (NOVELTY_VOICE.test(name) ? -200 : PREMIUM_VOICE.test(name) ? 100 : QUALITY_VOICE.test(name) ? 65 : 20) + (voice?.default ? 4 : 0);
};

export function selectLocaleVoice(voices = [], lang = 'en-US') {
  const req = String(lang || 'en-US').toLowerCase().replace('_', '-'), base = req.split('-')[0];
  let best = null, bestScore = -Infinity;
  for (const v of Array.isArray(voices) ? voices : []) { const s = scoreVoice(v, req, base); if (s > bestScore) { bestScore = s; best = v; } }
  return bestScore > -Infinity ? best : null;
}

const nativeSpeechPlugin = win => win?.Capacitor?.getPlatform?.() === 'android'
  ? (win.Capacitor.Plugins?.NativeSpeech || (typeof win.Capacitor.registerPlugin === 'function' ? win.Capacitor.registerPlugin('NativeSpeech') : null)) : null;

export function stopSpeech() {
  speechRequest += 1;
  const win = browserWindow();
  if (nativeSpeakTimer) { globalThis.clearTimeout(nativeSpeakTimer); nativeSpeakTimer = null; }
  if (activePlayback) { const cur = activePlayback; activePlayback = null; cur.stop(); }
  const synth = win?.speechSynthesis;
  if (synth && (synth.speaking || synth.pending)) synth.cancel?.();
  nativeSpeechPlugin(win)?.stop?.().catch?.(() => {});
  emitSpeechState(false);
}

function runPlayback({ detail, bind, start, cleanup, abort }) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => { if (settled) return; settled = true; if (activePlayback === handle) activePlayback = null; cleanup(); emitSpeechState(false); resolve(ok); };
    const handle = { stop: () => { abort?.(); finish(false); } };
    activePlayback = handle;
    bind(() => emitSpeechState(true, detail), () => finish(true), () => finish(false));
    emitSpeechState(true, detail);
    try { Promise.resolve(start()).catch(() => finish(false)); } catch { finish(false); }
  });
}

async function playRecordedAudio(url, rate, text) {
  const win = browserWindow();
  if (!url || typeof win?.Audio !== 'function') return false;
  const audio = new win.Audio(url), n = Number(rate), playbackRate = !Number.isFinite(n) || n >= 0.85 ? 1 : Math.max(0.65, Math.min(0.84, n));
  audio.playbackRate = playbackRate; audio.preload = 'auto';
  if ('preservesPitch' in audio) audio.preservesPitch = true;
  if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
  return runPlayback({
    detail: { text, slow: playbackRate < 0.85 }, start: () => audio.play(),
    bind: (s, e, err) => { audio.onplaying = s; audio.onended = e; audio.onerror = err; },
    cleanup: () => { audio.onplaying = audio.onended = audio.onerror = null; },
    abort: () => { audio.pause(); audio.removeAttribute?.('src'); audio.load?.(); }
  });
}

async function speakNatively(text, lang, rate, request) {
  const plugin = nativeSpeechPlugin(browserWindow());
  if (!plugin?.speak) return false;
  try {
    emitSpeechState(true, { text, slow: rate < 0.85 });
    await plugin.speak({ text, lang, rate });
    if (request === speechRequest) {
      const ms = Math.max(850, Math.min(4800, Math.round((text.length * 72 + 450) / Math.max(0.6, Number(rate) || 0.95))));
      nativeSpeakTimer = globalThis.setTimeout(() => { nativeSpeakTimer = null; if (request === speechRequest) emitSpeechState(false); }, ms);
    }
    return true;
  } catch (error) { emitSpeechState(false); console.warn('[SpeechService] Native speech failed; using browser fallback.', error); return false; }
}

function waitForVoices(synth, timeoutMs = 2400) {
  const initial = synth.getVoices?.() || [];
  if (initial.length) return Promise.resolve(initial);
  return new Promise(resolve => {
    let settled = false; const started = Date.now();
    const finish = (force = false) => {
      const cur = synth.getVoices?.() || [];
      if (settled || (!force && !cur.length && Date.now() - started < timeoutMs)) return;
      settled = true; synth.removeEventListener?.('voiceschanged', onEv); clearInterval(poll); clearTimeout(timer); resolve(cur);
    };
    const onEv = () => finish(), poll = setInterval(onEv, 120), timer = setTimeout(() => finish(true), timeoutMs);
    synth.addEventListener?.('voiceschanged', onEv, { once: true });
  });
}

async function speakInBrowser(text, lang, rate, request) {
  const win = browserWindow();
  if (!win?.speechSynthesis || typeof win.SpeechSynthesisUtterance !== 'function') return false;
  const voices = await waitForVoices(win.speechSynthesis);
  if (request !== speechRequest) return false;
  const voice = selectLocaleVoice(voices, lang);
  if (!voice && voices.length) return false;
  const u = Object.assign(new win.SpeechSynthesisUtterance(text), { lang: voice?.lang || lang, rate: Math.max(0.65, Math.min(1.2, Number(rate) || 0.95)), pitch: 1, ...(voice ? { voice } : {}) });
  return runPlayback({
    detail: { text, slow: u.rate < 0.85 }, start: () => win.speechSynthesis.speak(u),
    bind: (s, e, err) => { u.onstart = s; u.onend = e; u.onerror = err; }, cleanup: () => { u.onstart = u.onend = u.onerror = null; }
  });
}

export const speakWord = (text, lang = 'en-US', rate = 0.95, audioUrl = '') => speakText(text, { locale: lang, rate, audioUrl });
export async function speakText(text, { locale = 'en-US', rate = 0.95, audioUrl = '' } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return false;
  stopSpeech();
  const request = speechRequest;
  if (audioUrl && await playRecordedAudio(audioUrl, rate, cleanText)) return request === speechRequest;
  if (request !== speechRequest) return false;
  if (await speakNatively(cleanText, locale, rate, request)) return request === speechRequest;
  return request === speechRequest && speakInBrowser(cleanText, locale, rate, request);
}
