import test from 'node:test';
import assert from 'node:assert/strict';
import { onSpeechStateChange, selectLocaleVoice, speakWord } from '../js/services/speechService.js';
import { renderPracticeMascot, renderTalkingSprig, renderVoiceWave } from '../js/components/PracticeElements.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { saveGeminiSettings } from '../js/services/geminiSettings.js';
import { blobToBase64, createSpeechRecordingSession, transcribeAudioBlob } from '../js/services/speechInput.js';
import { geminiResponse, withGlobals } from './helpers/testEnv.mjs';

const makeAudioClass = instances => class {
  constructor(url) { this.url = url; this.playbackRate = 1; this.paused = false; instances.push(this); }
  play() { return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
  load() {}
};

test('voice selection, Talking Sprig mascot, and no-synthesizer fallback', async () => {
  const macVoices = ['Albert', 'Bad News', 'Bells', 'Eddy (English (US))', 'Fred', 'Samantha (English (US))', 'Zarvox'].map(name => ({ name, lang: 'en-US' }));
  assert.equal(selectLocaleVoice(macVoices, 'en-US').name, 'Samantha (English (US))');
  assert.equal(selectLocaleVoice([...macVoices, { name: 'Google US English', lang: 'en-US' }], 'en-US').name, 'Google US English');
  const localeVoices = [{ name: 'English', lang: 'en-GB' }, { name: 'US Natural', lang: 'en-US' }];
  assert.deepEqual([selectLocaleVoice(localeVoices, 'en-US').name, selectLocaleVoice(localeVoices, 'en-AU').name], ['US Natural', 'US Natural']);

  const ukVoices = [{ name: 'US Natural', lang: 'en-US' }, { name: 'Ukrainian', lang: 'uk-UA' }];
  assert.deepEqual([selectLocaleVoice(ukVoices, 'uk-UA').name, selectLocaleVoice(ukVoices.slice(0, 1), 'uk-UA')], ['Ukrainian', null]);
  assert.deepEqual([await speakWord('resilient'), await speakWord('')], [false, false]);

  const mascotHtml = renderPracticeMascot({ heading: 'Type what you hear', bubbleHtml: renderVoiceWave(), talking: true });
  for (const re of [/has-talking-mascot/, /data-sprig-talk/, /keepvocab-sprig-talk-closed\.webp/, /keepvocab-sprig-talk-open\.webp/, /duo-voice-wave/]) assert.match(mascotHtml, re);
  assert.match(renderTalkingSprig('celebrate'), /keepvocab-sprig-celebrate\.webp/);
});

test('recorded audio playback rates, state transitions, interruption, and synthesis fallback', async t => {
  const instances = [], states = [];
  t.after(onSpeechStateChange(s => states.push(s.speaking)));
  withGlobals(t, { window: { Audio: makeAudioClass(instances) } });

  const normal = speakWord('resilient', 'en-US', 0.95, 'resilient.mp3');
  instances[0].onended();
  assert.deepEqual([await normal, instances[0].playbackRate], [true, 1]);

  const slow = speakWord('resilient', 'en-US', 0.72, 'resilient.mp3');
  instances[1].onended();
  assert.deepEqual([await slow, instances[1].playbackRate, states.includes(true) && states.at(-1) === false], [true, 0.72, true]);

  const first = speakWord('first', 'en-US', 0.95, 'first.mp3'); await Promise.resolve();
  const second = speakWord('second', 'en-US', 0.95, 'second.mp3'); await Promise.resolve();
  instances[3].onended();
  assert.deepEqual([instances[2].paused, await first, await second], [true, false, true]);

  let speechCalls = 0;
  globalThis.window = { Audio: makeAudioClass(instances), SpeechSynthesisUtterance: class {},
    speechSynthesis: { cancel() {}, getVoices: () => [{ name: 'Samantha', lang: 'en-US' }], speak() { speechCalls += 1; } } };
  const c1 = speakWord('first', 'en-US', 0.95, 'first.mp3'), c2 = speakWord('second', 'en-US', 0.95, 'second.mp3');
  instances[5].onended();
  assert.deepEqual([await c1, await c2, speechCalls], [false, true, 0]);

  let spoken = null;
  globalThis.window = { SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    speechSynthesis: { cancel() {}, getVoices: () => [], addEventListener() {}, removeEventListener() {}, speak(u) { spoken = u; queueMicrotask(() => u.onend()); } } };
  assert.deepEqual([await speakWord('Hello!', 'en-US', 0.95), spoken.lang, spoken.voice], [true, 'en-US', undefined]);
});

test('speech input encodes audio for Gemini, reuses mic streams, respects denied permissions, and avoids Electron preflight', async t => {
  const storage = new MemoryStorage();
  saveGeminiSettings({ apiKey: 'AIza-example-device-key-123456789' }, storage, { silent: true });
  const audio = new Blob(['voice-bytes'], { type: 'audio/webm' });
  assert.equal(await blobToBase64(audio), 'dm9pY2UtYnl0ZXM=');
  let reqBody;
  const transcript = await transcribeAudioBlob(audio, { storage, fetchImpl: async (_u, opts) => (reqBody = JSON.parse(opts.body), geminiResponse('I faced my adversary calmly.')) });
  assert.deepEqual([transcript, reqBody.contents[0].parts[0].inlineData.mimeType, reqBody.contents[0].parts[0].inlineData.data], ['I faced my adversary calmly.', 'audio/webm', 'dm9pY2UtYnl0ZXM=']);

  let requests = 0, permissionRequests = 0, stoppedTracks = 0;
  const stream = { getTracks: () => [{ readyState: 'live', stop: () => { stoppedTracks += 1; } }], getAudioTracks: () => [{ readyState: 'live' }] };
  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.state = 'inactive'; this.mimeType = 'audio/webm'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.dispatchEvent(new Event('stop')); }
  }
  t.mock.getter(globalThis, 'navigator', () => ({ mediaDevices: { getUserMedia: async () => (++requests, stream) } }));
  withGlobals(t, { MediaRecorder: FakeMediaRecorder });

  const session = createSpeechRecordingSession({ requestPermission: async () => (++permissionRequests, true) });
  await session.prepare();
  await (await session.createRecorder()).stop();
  await (await session.createRecorder()).stop();
  assert.deepEqual([requests, permissionRequests, stoppedTracks], [1, 1, 0]);
  session.close();
  assert.equal(stoppedTracks, 1);

  requests = 0;
  await assert.rejects(createSpeechRecordingSession({ requestPermission: async () => false }).prepare(), /Microphone access is off/);
  assert.equal(requests, 0);

});
