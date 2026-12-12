import { DEFAULT_GEMINI_LIVE_MODEL } from './geminiSettings.js?v=18908';
import { base64ToBytes, bytesToBase64 } from '../utils/base64.js?v=18908';

export const GEMINI_LIVE_MODEL = DEFAULT_GEMINI_LIVE_MODEL, BARGE_IN_LEVEL = 0.12, BARGE_IN_FRAMES = 2;

export async function parseGeminiLiveMessage(data) {
  if (typeof data === 'string') return JSON.parse(data);
  if (typeof Blob !== 'undefined' && data instanceof Blob) return JSON.parse(await data.text());
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return JSON.parse(new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  }
  if (data && typeof data === 'object') return data;
  throw new TypeError('Gemini Live returned an unsupported message format.');
}

export function buildGeminiLiveUrl(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('A Gemini API key is required.');
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`;
}

export const buildGeminiSetupMessage = (instruction, model = GEMINI_LIVE_MODEL) => ({
  setup: { model: `models/${model}`, generationConfig: { responseModalities: ['AUDIO'] }, inputAudioTranscription: {}, outputAudioTranscription: {},
    realtimeInputConfig: { automaticActivityDetection: { disabled: false, prefixPaddingMs: 40, silenceDurationMs: 800 } }, systemInstruction: { parts: [{ text: String(instruction || '') }] } }
});

export function float32ToPcm16(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) { const v = Math.max(-1, Math.min(1, samples[i])); pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff; }
  return pcm;
}

export function downsampleAudio(samples, sourceRate, targetRate = 16000) {
  if (sourceRate === targetRate) return samples;
  const ratio = sourceRate / targetRate, len = Math.max(1, Math.round(samples.length / ratio)), out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    const start = Math.floor(i * ratio), end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = start; j < end; j += 1) sum += samples[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}

export function microphoneAccessError(error) {
  if (error?.name === 'NotAllowedError' || /permission denied|not allowed/i.test(String(error?.message || ''))) {
    const isMac = /Mac/i.test(String(globalThis.navigator?.userAgent || globalThis.navigator?.platform || ''));
    return new Error(isMac ? 'Microphone permission was denied. Allow KeepVocab in System Settings → Privacy & Security → Microphone, then restart the app.' : 'Microphone permission was denied. Allow Microphone for KeepVocab in Android Settings, then try again.');
  }
  return error instanceof Error ? error : new Error('Microphone access failed.');
}

function pcm16ToFloat32(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < out.length; i += 1) { const s = view.getInt16(i * 2, true); out[i] = s / (s < 0 ? 0x8000 : 0x7fff); }
  return out;
}

export class GeminiLiveSession extends EventTarget {
  socket = null; muted = false; nextAudioTime = 0; outputGeneration = 0; loudInputFrames = 0; closedByUser = false; lifecycleVersion = 0;
  constructor() { super(); this.outputSources = new Set(); this.resetState(); }
  resetState() { this.stream = this.processor = this.inputSource = this.inputContext = this.outputContext = null; this.sessionStatus = 'closed'; this.pendingAudioChunks = 0; this.pendingTurnComplete = false; this.ignoreCurrentModelAudio = false; }
  emit(name, detail) { this.dispatchEvent(new CustomEvent(name, { detail })); }
  updateStatus(status) { this.sessionStatus = status; this.emit('status', status); }
  idleStatus() { return this.muted ? 'muted' : 'listening'; }
  async ensureAudioContext(kind, options) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error(`This browser does not support live audio ${kind === 'inputContext' ? 'recording' : 'playback'}.`);
    if (!this[kind]) this[kind] = new Ctor(options);
    await this[kind].resume(); return this[kind];
  }
  async prepareAudioOutput() { await this.ensureAudioContext('outputContext', { sampleRate: 24000 }); }

  async connect({ apiKey, instruction, model = GEMINI_LIVE_MODEL }) {
    this.closedByUser = false; this.updateStatus('connecting');
    const socket = (this.socket = new WebSocket(buildGeminiLiveUrl(apiKey)));
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = err => { if (!settled) { settled = true; window.clearTimeout(timeout); reject(err); } };
      const timeout = window.setTimeout(() => { fail(new Error('Gemini Live took too long to connect.')); if (socket.readyState < 2) socket.close(1000, 'Connection timed out'); }, 15000);
      socket.addEventListener('open', () => { if (!this.closedByUser && this.socket === socket) socket.send(JSON.stringify(buildGeminiSetupMessage(instruction, model))); });
      socket.addEventListener('message', async e => {
        try {
          const msg = await parseGeminiLiveMessage(e.data);
          if (this.closedByUser || this.socket !== socket) return;
          if (msg.setupComplete && !settled) { settled = true; window.clearTimeout(timeout); this.updateStatus('ready'); resolve(); }
          this.handleServerMessage(msg);
        } catch (err) { if (!this.closedByUser && this.socket === socket) { fail(err); this.emit('error', err); } }
      });
      socket.addEventListener('error', () => { const err = new Error('Gemini Live could not connect. Check the key and your network.'); fail(err); if (!this.closedByUser && this.socket === socket) this.emit('error', err); });
      socket.addEventListener('close', e => {
        window.clearTimeout(timeout);
        const err = new Error(this.closedByUser ? 'The live lesson was cancelled.' : `Gemini Live disconnected${e.reason ? `: ${e.reason}` : '.'}`);
        fail(err); if (this.socket !== socket) return;
        if (!this.closedByUser && e.code !== 1000) this.emit('error', err);
        this.updateStatus('closed'); void this.disconnect().catch(() => {});
      });
    });
  }

  async startMicrophone() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser does not support microphone access.');
    const lifecycle = this.lifecycleVersion; let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch (error) { throw microphoneAccessError(error); }
    if (lifecycle !== this.lifecycleVersion) { stream.getTracks().forEach(t => t.stop()); return false; }
    this.stream = stream;
    const ctx = await this.ensureAudioContext('inputContext');
    if (lifecycle !== this.lifecycleVersion) return false;
    this.inputSource = ctx.createMediaStreamSource(stream); this.processor = ctx.createScriptProcessor(4096, 1, 1);
    this.processor.onaudioprocess = e => {
      if (this.muted || this.socket?.readyState !== WebSocket.OPEN) return;
      const src = e.inputBuffer.getChannelData(0), level = Math.min(1, src.reduce((s, v) => s + Math.abs(v), 0) / src.length * 5);
      if (this.sessionStatus === 'speaking' && level >= BARGE_IN_LEVEL) { if (++this.loudInputFrames >= BARGE_IN_FRAMES) this.interruptOutput('voice'); } else this.loudInputFrames = 0;
      const pcm = float32ToPcm16(downsampleAudio(src, ctx.sampleRate, 16000));
      this.socket.send(JSON.stringify({ realtimeInput: { audio: { data: bytesToBase64(pcm.buffer), mimeType: 'audio/pcm;rate=16000' } } }));
      this.emit('level', level);
    };
    this.inputSource.connect(this.processor); this.processor.connect(ctx.destination);
    this.updateStatus('listening'); return true;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    for (const track of this.stream?.getAudioTracks?.() || []) track.enabled = !this.muted;
    this.updateStatus(this.sessionStatus === 'speaking' || this.outputSources.size || this.pendingAudioChunks || this.pendingTurnComplete ? 'speaking' : this.idleStatus());
  }
  sendText(text) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    if (this.sessionStatus === 'speaking') this.interruptOutput('typed');
    this.socket.send(JSON.stringify({ realtimeInput: { text: String(text) } })); return true;
  }
  cancelOutputAudio() {
    this.outputGeneration += 1;
    for (const source of this.outputSources) { try { source.stop(); } catch {} try { source.disconnect(); } catch {} }
    this.outputSources.clear(); this.nextAudioTime = this.outputContext?.currentTime || 0;
  }
  finishOutputTurnIfReady() {
    if (!this.pendingTurnComplete || this.pendingAudioChunks || this.outputSources.size) return;
    this.pendingTurnComplete = false; this.emit('turncomplete', true); this.updateStatus(this.idleStatus());
  }
  interruptOutput(source = 'button') {
    if (this.sessionStatus !== 'speaking' && !this.outputSources.size) return false;
    this.ignoreCurrentModelAudio = true; this.pendingTurnComplete = false; this.loudInputFrames = 0;
    this.cancelOutputAudio(); this.updateStatus(this.idleStatus()); this.emit('interrupted', { source });
    return true;
  }

  handleServerMessage(message) {
    const c = message.serverContent; if (!c) return;
    if (c.inputTranscription?.text) this.emit('transcript', { role: 'learner', text: c.inputTranscription.text });
    if (c.outputTranscription?.text) this.emit('transcript', { role: 'coach', text: c.outputTranscription.text });
    if (c.interrupted) { this.pendingTurnComplete = false; this.cancelOutputAudio(); this.ignoreCurrentModelAudio = false; return this.updateStatus(this.idleStatus()); }
    if (c.modelTurn && !this.ignoreCurrentModelAudio) this.updateStatus('speaking');
    if (!this.ignoreCurrentModelAudio) for (const p of c.modelTurn?.parts || []) {
      if (p.inlineData?.data) void this.playAudio(p.inlineData.data, Number(String(p.inlineData.mimeType || '').match(/rate=(\d+)/)?.[1] || 24000)).catch(err => { if (!this.closedByUser) this.emit('error', err); });
    }
    if (c.turnComplete) { this.ignoreCurrentModelAudio = false; this.pendingTurnComplete = true; this.finishOutputTurnIfReady(); }
  }

  async playAudio(base64, sampleRate) {
    const generation = this.outputGeneration; this.pendingAudioChunks += 1;
    try {
      const ctx = await this.ensureAudioContext('outputContext', { sampleRate });
      if (generation !== this.outputGeneration || this.ignoreCurrentModelAudio) return;
      const samples = pcm16ToFloat32(base64ToBytes(base64)), buffer = ctx.createBuffer(1, samples.length, sampleRate), source = ctx.createBufferSource();
      buffer.copyToChannel(samples, 0); source.buffer = buffer; source.connect(ctx.destination); this.outputSources.add(source);
      source.onended = () => { this.outputSources.delete(source); try { source.disconnect(); } catch {} this.finishOutputTurnIfReady(); };
      const startAt = Math.max(ctx.currentTime, this.nextAudioTime); source.start(startAt); this.nextAudioTime = startAt + buffer.duration;
    } finally { this.pendingAudioChunks = Math.max(0, this.pendingAudioChunks - 1); this.finishOutputTurnIfReady(); }
  }

  async disconnect() {
    this.closedByUser = true; this.lifecycleVersion += 1; this.pendingTurnComplete = false; this.cancelOutputAudio();
    const socket = this.socket; this.socket = null;
    if (socket?.readyState < 2) socket.close(1000, 'Lesson ended');
    this.processor?.disconnect(); this.inputSource?.disconnect();
    for (const track of this.stream?.getTracks?.() || []) track.stop();
    if (this.inputContext && this.inputContext.state !== 'closed') await this.inputContext.close();
    if (this.outputContext && this.outputContext.state !== 'closed') await this.outputContext.close();
    this.resetState();
  }
}
