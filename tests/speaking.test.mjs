import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCoachInitiativeCue, buildSpeakingInstruction, DEFAULT_SPEAKING_LEVEL, FREE_CONVERSATION_LESSON, getLessonPlan, getSpeakingLesson, SPEAKING_CATEGORIES, SPEAKING_LESSONS } from '../js/data/speakingLessons.js';
import { buildGeminiLiveUrl, buildGeminiSetupMessage, downsampleAudio, float32ToPcm16, GEMINI_LIVE_MODEL, GeminiLiveSession, microphoneAccessError, parseGeminiLiveMessage } from '../js/services/geminiLive.js';
import { detectUsedPhrases, getLessonPhrases, lessonPhraseLibraryEntries, lessonPhrasesMissingFromLibrary, phraseMeaningHint, recordPhrasePractice, saveLessonPhrasesToLibrary, selectPhrasesForLesson, SPEAKING_CONTEXT_PROFILES } from '../js/services/speakingPhrases.js';
import { buildVocabularySpeakingInstruction, detectSpeakingActivations, selectSpeakingTargets, speakingContextRelevance, speakingSessionHighlights, storeSpeakingActivations } from '../js/services/speakingVocabulary.js';
import { withGlobals } from './helpers/testEnv.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = rel => readFileSync(resolve(ROOT, rel), 'utf8');

class TestWebSocket extends EventTarget {
  static OPEN = 1; static instances = []; readyState = 0;
  constructor() { super(); TestWebSocket.instances.push(this); }
  send() {}
  close(code = 1000, reason = '') { this.readyState = 3; this.dispatchEvent(Object.assign(new Event('close'), { code, reason })); }
}

test('speaking curriculum, phrases, Ukrainian hints, B2 defaults, and coaching instructions', () => {
  assert.deepEqual([SPEAKING_CATEGORIES.length, SPEAKING_LESSONS.length, new Set(SPEAKING_LESSONS.map(l => l.id)).size], [6, 84, 84]);
  for (const cat of SPEAKING_CATEGORIES) assert.equal(SPEAKING_LESSONS.filter(l => l.category === cat.id).length, 14);
  const coveredIds = new Set(SPEAKING_CONTEXT_PROFILES.flatMap(p => p.lessonIds));
  for (const lesson of [...SPEAKING_LESSONS, FREE_CONVERSATION_LESSON]) {
    assert.ok(lesson.title && lesson.goal && lesson.learnerRole && lesson.coachRole && lesson.scenarioTwist && lesson.targetPhrases.length >= 3 && lesson.coachQuestions.length >= 3 && getLessonPlan(lesson).length === 5 && lesson.duration >= 5 && lesson.duration <= 12);
    assert.equal(coveredIds.has(lesson.id), true, `missing phrase profile for ${lesson.id}`);
    const phrases = getLessonPhrases(lesson);
    assert.ok(phrases.length >= 3 && phrases.every(i => i.nonLiteral && i.meaning && i.example && /[а-яіїєґ]/iu.test(i.translation)), lesson.id);
    assert.ok(lessonPhraseLibraryEntries(lesson).every(i => i.translationLanguage === 'uk' && i.translation));
  }

  const deadline = getSpeakingLesson('negotiate-deadline');
  const selected = selectPhrasesForLesson(deadline, {}, { limit: 2, now: new Date('2026-08-25T10:00:00Z') });
  assert.deepEqual(selected.map(i => i.text), ['buy some time', 'meet halfway']);
  const practiced = recordPhrasePractice({}, selected, [{ role: 'learner', text: 'A phased launch could buy some time.' }], new Date('2026-08-25T10:00:00Z'));
  assert.deepEqual([practiced.results[0].used, practiced.results[0].intervalDays, practiced.results[1].used], [true, 1, false]);
  assert.match(practiced.results[0].nextReviewAt, /^2026-08-26/);

  const entries = lessonPhraseLibraryEntries(deadline);
  assert.deepEqual([entries.length, entries.map(e => e.word), lessonPhrasesMissingFromLibrary(deadline, []).length, lessonPhrasesMissingFromLibrary(deadline, entries).length],
    [3, ['buy some time', 'meet halfway', 'draw the line'], 3, 0]);
  assert.ok(entries.every(e => e.partOfSpeech === 'idiomatic expression' && e.definition && e.example));
  const stored = [], lib = { getWords: () => stored, addWords: w => (stored.push(...w), w) };
  assert.deepEqual([saveLessonPhrasesToLibrary(deadline, lib).saved.length, saveLessonPhrasesToLibrary(deadline, lib).saved.length, stored.length], [3, 0, 3]);
  assert.deepEqual([DEFAULT_SPEAKING_LEVEL, FREE_CONVERSATION_LESSON.level, SPEAKING_LESSONS.filter(l => l.level === 'B2').length], ['B2', 'B2', 58]);

  const presentInst = buildSpeakingInstruction(getSpeakingLesson('present-idea'));
  for (const re of [/Present your idea/, /Learner level: B1/, /The learner is a product specialist/, /one question at a time/, /never pretend to provide phoneme-level scoring/]) assert.match(presentInst, re);

  const brief = getSpeakingLesson('clarify-brief');
  assert.deepEqual(getLessonPlan(brief).map(s => s.phase), ['Warm up', 'Build', 'Challenge', 'Resolve', 'Improve']);
  assert.match(getLessonPlan(brief)[2].detail, /speed, quality, and low cost/);
  assert.match(buildCoachInitiativeCue(brief, 'start'), /Do not wait for the learner/);
  for (const re of [/offer two concrete answer options/, /To make sure I understand/]) assert.match(buildCoachInitiativeCue(brief, 'silence'), re);
  for (const re of [/Structured lesson plan:/, /always carry the initiative/, /If the learner says “I don’t know”/]) assert.match(buildSpeakingInstruction(brief), re);

  const target = { text: 'meet halfway', meaning: 'reach a compromise', translation: 'піти на взаємний компроміс' };
  assert.deepEqual([
    detectUsedPhrases([target], [{ role: 'learner', text: 'We met halfway on the date.' }]).length,
    detectUsedPhrases([target], [{ role: 'coach', text: 'We met halfway.' }]).length,
    detectUsedPhrases([target], [{ role: 'learner', text: 'We meet halfwayish.' }]).length,
    phraseMeaningHint(target, { getItem: () => null }),
    phraseMeaningHint(target, { getItem: () => JSON.stringify({ translationLanguage: 'uk' }) })
  ], [1, 0, 0, 'reach a compromise', 'піти на взаємний компроміс']);
});

test('Gemini Live setup, parsing, audio conversion, interruption, and UI/packaging contracts', async () => {
  const msg = buildGeminiSetupMessage('Coach this learner.');
  assert.deepEqual([msg.setup.model, msg.setup.generationConfig.responseModalities, msg.setup.inputAudioTranscription, msg.setup.outputAudioTranscription, msg.setup.systemInstruction.parts[0].text],
    [`models/${GEMINI_LIVE_MODEL}`, ['AUDIO'], {}, {}, 'Coach this learner.']);
  const aad = msg.setup.realtimeInputConfig.automaticActivityDetection;
  assert.deepEqual([aad.disabled, aad.prefixPaddingMs, aad.silenceDurationMs], [false, 40, 800]);
  assert.match(buildGeminiLiveUrl('key with spaces'), /^wss:\/\/.*key=key%20with%20spaces$/);

  const payload = { serverContent: { turnComplete: true } }, json = JSON.stringify(payload), bytes = new TextEncoder().encode(json);
  for (const input of [json, new Blob([json], { type: 'application/json' }), bytes.buffer, bytes]) assert.deepEqual(await parseGeminiLiveMessage(input), payload);
  assert.equal(await parseGeminiLiveMessage(payload), payload);
  await assert.rejects(() => parseGeminiLiveMessage(new Blob(['[object Object]'])), /not valid JSON|Unexpected/);

  assert.equal(downsampleAudio(new Float32Array(480).fill(.5), 48000, 16000).length, 160);
  assert.deepEqual([...float32ToPcm16(new Float32Array([-2, -.5, 0, .5, 2]))], [-32768, -16384, 0, 16383, 32767]);
  assert.match(microphoneAccessError(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })).message, /Allow Microphone for KeepVocab in Android Settings/);

  const session = new GeminiLiveSession();
  let stopped = 0, disconnected = 0; const statuses = [];
  const makeSrc = () => ({ stop: () => { stopped += 1; }, disconnect: () => { disconnected += 1; } });
  session.outputContext = { currentTime: 12.5 }; session.sessionStatus = 'speaking';
  session.outputSources.add(makeSrc()); session.outputSources.add(makeSrc());
  session.addEventListener('status', e => statuses.push(e.detail));
  assert.deepEqual([session.interruptOutput('button'), stopped, disconnected, session.outputSources.size, session.nextAudioTime, session.ignoreCurrentModelAudio, statuses],
    [true, 2, 2, 0, 12.5, true, ['listening']]);

  const service = read('js/services/geminiLive.js'), component = read('js/components/SpeakingMode.js'), sw = read('sw.js');
  assert.doesNotMatch(service, /AIza[0-9A-Za-z_-]{20,}/);
  assert.doesNotMatch(component, /localStorage\.setItem\(GEMINI_KEY_STORAGE|DEFAULT_GEMINI_API_KEY/);
});

test('Gemini Live lifecycle handles connect cancellation, early close, late mic grants, and pending audio disconnect', async t => {
  withGlobals(t, { window: { setTimeout, clearTimeout }, WebSocket: TestWebSocket });
  const s1 = new GeminiLiveSession(), c1 = s1.connect({ apiKey: 'test-key', instruction: 'Practise English.' });
  const rej1 = assert.rejects(c1, /cancelled/);
  await s1.disconnect(); await rej1;
  assert.deepEqual([TestWebSocket.instances.at(-1).readyState, s1.socket], [3, null]);

  const s2 = new GeminiLiveSession(), c2 = s2.connect({ apiKey: 'test-key', instruction: 'Practise English.' });
  TestWebSocket.instances.at(-1).close(1000);
  await assert.rejects(c2, /disconnected/);
  assert.equal(s2.socket, null);

  const mediaDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
  t.after(() => { if (mediaDesc) Object.defineProperty(globalThis.navigator, 'mediaDevices', mediaDesc); else delete globalThis.navigator.mediaDevices; });
  let grant, stopped = 0;
  Object.defineProperty(globalThis.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => new Promise(r => { grant = r; }) } });
  const s3 = new GeminiLiveSession(), mic = s3.startMicrophone();
  await s3.disconnect();
  grant({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
  assert.deepEqual([await mic, stopped, s3.stream], [false, 1, null]);

  let resume;
  globalThis.window = { AudioContext: class { state = 'suspended'; currentTime = 0; resume() { return new Promise(r => { resume = r; }); } async close() { this.state = 'closed'; } } };
  const s4 = new GeminiLiveSession(), audio = s4.playAudio('AAAA', 24000);
  await s4.disconnect(); resume(); await audio;
  assert.deepEqual([s4.pendingAudioChunks, s4.outputSources.size], [0, 0]);
});

test('speaking vocabulary targets, context relevance, learner activation detection, and scheduler storage', () => {
  const now = new Date('2026-08-15T10:00:00.000Z');
  const words = [
    { id: 'due', word: 'adversary', definition: 'an opponent', createdAt: '2026-07-01T00:00:00.000Z', nextReviewDate: '2026-08-14T00:00:00.000Z', mastery: { recall: .7, speaking: 0 } },
    { id: 'weak', word: 'meager', definition: 'lacking in quantity', createdAt: '2026-08-10T00:00:00.000Z', nextReviewDate: '2026-09-14T00:00:00.000Z', mastery: { recall: .6, speaking: 0 }, mistakes: { recentFailures: 3, consecutiveFailures: 2 } },
    { id: 'easy', word: 'bestow', definition: 'to give as an honor', createdAt: '2026-01-01T00:00:00.000Z', nextReviewDate: '2026-09-14T00:00:00.000Z', mastery: { recall: .9, speaking: .8 } }
  ];
  const ready = words.map(w => w.id === 'weak' ? { ...w, nextReviewDate: now.toISOString() } : w);
  assert.deepEqual(selectSpeakingTargets(ready, { limit: 2, now }).map(w => w.id).sort(), ['due', 'weak']);
  assert.deepEqual(selectSpeakingTargets(words, { limit: 3, now }).map(w => w.id), ['due']);

  const lesson = getSpeakingLesson('negotiate-deadline');
  const cands = [
    { id: 'deadline', word: 'constraint', definition: 'a limitation that restricts a project or schedule', createdAt: now.toISOString(), nextReviewDate: now.toISOString() },
    { id: 'romance', word: 'infatuated', definition: 'filled with an intense but short-lived romantic attraction', createdAt: now.toISOString(), nextReviewDate: now.toISOString() },
    { id: 'anger', word: 'salty', definition: 'annoyed or resentful', createdAt: now.toISOString(), nextReviewDate: now.toISOString() }
  ];
  assert.ok(speakingContextRelevance(cands[0], lesson) > 0);
  assert.deepEqual([speakingContextRelevance(cands[1], lesson), speakingContextRelevance(cands[2], lesson), selectSpeakingTargets(cands, { lesson, limit: 3, now }).map(i => i.id)], [0, 0, ['deadline']]);

  const acts = detectSpeakingActivations(words.slice(0, 2), [{ role: 'coach', text: 'Tell me about an adversary.' }, { role: 'learner', text: 'The meal was meager, so we ordered more.' }]);
  assert.deepEqual(acts.map(i => [i.word.id, i.used]), [['due', false], ['weak', true]]);
  assert.match(buildVocabularySpeakingInstruction(words.slice(0, 2)), /Do not order the learner/);

  const settings = {}; let saved = structuredClone(words.slice(0, 2));
  const persistence = { getWords: () => structuredClone(saved), saveWords: n => { saved = structuredClone(n); }, recordReview: () => {}, getSettings: () => structuredClone(settings), updateSettings: p => Object.assign(settings, structuredClone(p)) };
  const transcript = [{ role: 'learner', text: 'We faced a determined adversary in the final.' }];
  const stored = storeSpeakingActivations(words.slice(0, 2), transcript, persistence), updated = saved.find(w => w.id === 'due');
  assert.deepEqual([stored.find(i => i.word.id === 'due').used, updated.mastery.speaking > 0, updated.lastExerciseResult.recallType, speakingSessionHighlights(transcript, stored).used[0].id], [true, true, 'speaking', 'due']);

  assert.ok(detectSpeakingActivations([{ id: 'past', word: 'speak', definition: 'To talk.', partOfSpeech: 'verb' }, { id: 'plural', word: 'child', definition: 'A young person.', partOfSpeech: 'noun' }],
    [{ role: 'learner', text: 'I spoke to the children.' }]).every(i => i.used));
});
