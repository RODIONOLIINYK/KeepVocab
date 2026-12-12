import { definitionForLearning } from '../services/learningDefinitions.js?v=18908';
import { escapeHtml, on, onAll } from '../utils/html.js';
import { SPEAKING_CATEGORIES, SPEAKING_LESSONS, FREE_CONVERSATION_LESSON, DEFAULT_SPEAKING_LEVEL, getSpeakingLesson, getLessonPlan, buildCoachInitiativeCue, buildSpeakingInstruction } from '../data/speakingLessons.js?v=18908';
import { GeminiLiveSession } from '../services/geminiLive.js?v=18908';
import { getGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { recordSpeakingStats } from '../services/learningStats.js?v=18908';
import { buildVocabularySpeakingInstruction, selectSpeakingTargets, speakingSessionHighlights, storeSpeakingActivations } from '../services/speakingVocabulary.js?v=18908';
import { buildPhraseCoachingInstruction, detectUsedPhrases, lessonPhraseLibraryEntries, phraseLearningStatus, phraseMeaningHint, recordPhrasePractice, saveLessonPhrasesToLibrary, selectPhrasesForLesson } from '../services/speakingPhrases.js?v=18908';
import { getActivePracticeWords, ensureDailyStudyPlan, recordModeWordSelections } from '../services/wordSelection.js?v=18908';
import { navigateTo as navigate } from '../utils/navigation.js';
import { getTranslationLanguage, getTranslationName } from '../services/translationSettings.js?v=18908';

const PROGRESS_STORAGE = 'keepvocab_speaking_progress_v1', COACH = 'Mira', CATEGORY_BY_ID = new Map(SPEAKING_CATEGORIES.map(c => [c.id, c]));
export const COACH_SILENCE_MS = 9000;
let activeSession = null, sessionTimer = null, initiativeTimer = null;

const getGeminiKey = () => getGeminiSettings().apiKey || '';
const orbHtml = (status = 'idle', level = 0) => `<div class="speaking-orb ${escapeHtml(status)}" id="speaking-orb" style="--voice-level:${Math.max(.15, level)}" aria-hidden="true"><span class="orb-ripple one"></span><span class="orb-ripple two"></span><div class="orb-core">${[0.55, 0.82, 1, 0.72, 0.92, 0.62, 0.78].map((h, i) => `<i style="--bar:${h};--bar-delay:${i * 70}ms"></i>`).join('')}</div></div>`;
const transcriptHtml = (entries, empty) => entries.length ? entries.map(e => `<div class="transcript-turn ${e.role}"><span>${e.role === 'coach' ? COACH : 'You'}</span><p>${escapeHtml(e.text)}</p></div>`).join('') : empty;

function readProgress() {
  const defaults = { completed: [], lastLessonId: 'rent-apartment', weeklyGoal: 5, level: DEFAULT_SPEAKING_LEVEL };
  try {
    const synced = driveSync.getSettings().speakingProgress, saved = synced && typeof synced === 'object' ? synced : (JSON.parse(localStorage.getItem(PROGRESS_STORAGE) || '{}') || {});
    return { ...defaults, ...saved, completed: Array.isArray(saved.completed) ? saved.completed : [] };
  } catch { return defaults; }
}
const writeProgress = progress => { progress.updatedAt = new Date().toISOString(); localStorage.setItem(PROGRESS_STORAGE, JSON.stringify(progress)); driveSync.updateSettings({ speakingProgress: progress }); };

function mergeTranscript(entries, role, text) {
  const clean = String(text || '').trim(); if (!clean) return entries;
  const last = entries.at(-1);
  if (last?.role === role) last.text = `${last.text} ${clean}`.trim(); else entries.push({ role, text: clean });
  return entries;
}

const speakingInstruction = (lesson, phraseTargets, vocabTargets) => `${buildSpeakingInstruction(lesson, phraseTargets)}${buildVocabularySpeakingInstruction(vocabTargets)}${buildPhraseCoachingInstruction(phraseTargets)}\nPreferred meaning-hint language: ${getTranslationName()}. Keep the conversation, corrections, and feedback in English. If the learner asks for a translation or meaning hint, provide a short ${getTranslationName()} explanation, then return to English practice.`;

function renderCatalog(container, onNavigate) {
  const progress = readProgress(), completed = new Set(progress.completed || []), learnerLevel = progress.level || DEFAULT_SPEAKING_LEVEL, saved = getSpeakingLesson(progress.lastLessonId);
  const lastLesson = saved?.level === learnerLevel ? saved : SPEAKING_LESSONS.find(l => l.level === learnerLevel && !completed.has(l.id)) || SPEAKING_LESSONS.find(l => l.level === learnerLevel) || SPEAKING_LESSONS[15];
  const weeklyGoal = progress.weeklyGoal || 5, weeklyCount = Math.min(weeklyGoal, completed.size);
  let categoryFilter = 'all'; let levelFilter = learnerLevel;

  const renderLessons = () => {
    const filtered = SPEAKING_LESSONS.filter(l => (categoryFilter === 'all' || l.category === categoryFilter) && (levelFilter === 'all' || l.level === levelFilter));
    const grid = container.querySelector('#speaking-lesson-grid'); if (!grid) return;
    container.querySelector('#speaking-result-count').textContent = `${filtered.length} ${filtered.length === 1 ? 'lesson' : 'lessons'}`;
    grid.innerHTML = filtered.map((l, i) => {
      const cat = CATEGORY_BY_ID.get(l.category), done = completed.has(l.id);
      return `<article class="speaking-lesson-card" style="--lesson-index:${Math.min(i, 8)}" data-lesson-card="${escapeHtml(l.id)}"><div class="lesson-icon ${escapeHtml(cat.tone)}"><i class="fa-solid ${escapeHtml(cat.icon)}"></i>${done ? '<span class="lesson-done"><i class="fa-solid fa-check"></i></span>' : ''}</div><div class="lesson-card-copy"><div class="lesson-card-heading"><h3>${escapeHtml(l.title)}</h3><span>${escapeHtml(cat.label)}</span></div><div class="lesson-meta"><span>${escapeHtml(l.level)}</span><span><i class="fa-regular fa-clock"></i> ${l.duration} min</span></div><p>${escapeHtml(l.goal)}</p></div><button class="lesson-start-btn" data-open-speaking-lesson="${escapeHtml(l.id)}" aria-label="${done ? 'Practice again' : 'Start'} ${escapeHtml(l.title)}">${done ? 'Practice again' : 'Start'} <i class="fa-solid fa-arrow-right"></i></button></article>`;
    }).join('');
    onAll(grid, '[data-open-speaking-lesson]', 'click', btn => renderLessonPreview(container, btn.dataset.openSpeakingLesson, onNavigate));
  };

  container.innerHTML = `<section class="speaking-hub full-view-stack" aria-labelledby="speaking-heading">
    <div class="speaking-title-row"><div><span class="eyebrow"><i class="fa-solid fa-microphone-lines"></i> Live conversation practice · ${escapeHtml(learnerLevel)}</span><h1 id="speaking-heading">AI Speaking</h1><p>Upper-intermediate conversations with useful, focused feedback.</p></div><button class="speaking-settings-btn" id="speaking-settings" title="Gemini connection settings"><i class="fa-solid fa-key"></i><span>Gemini setup</span></button></div>
    <section class="speaking-hero"><div class="speaking-hero-copy"><span class="hero-kicker">Your ${escapeHtml(learnerLevel)} pathway</span><h2>Speak with confidence and precision</h2><p>Explain ideas in detail, handle nuanced situations, and turn recurring mistakes into useful habits.</p><div class="weekly-progress"><div><span>Weekly progress</span><strong>${weeklyCount} of ${weeklyGoal} lessons</strong></div><i><b style="width:${Math.round(weeklyCount / Math.max(1, weeklyGoal) * 100)}%"></b></i></div><div class="hero-action-row"><button class="btn-green-solid hero-continue" id="speaking-continue">${completed.has(lastLesson.id) ? 'Practice again' : 'Continue lesson'} <i class="fa-solid fa-arrow-right"></i></button><div><strong>${escapeHtml(lastLesson.title)}</strong><span>${lastLesson.level} · ${lastLesson.duration} min</span></div></div></div><div class="speaking-hero-visual">${orbHtml('preview')}<span class="floating-word one">Try it</span><span class="floating-word two">You’ve got this</span><span class="floating-word three">Speak freely</span></div></section>
    <div class="speaking-filter-row" aria-label="Speaking lesson filters"><div class="speaking-category-tabs"><button class="active" data-speaking-category="all"><i class="fa-solid fa-grip"></i> All topics</button>${SPEAKING_CATEGORIES.map(c => `<button data-speaking-category="${c.id}"><i class="fa-solid ${c.icon}"></i> ${escapeHtml(c.label)}</button>`).join('')}</div><label class="speaking-level-filter">Your level <select id="speaking-level"><option value="all">All levels</option>${['A1', 'A2', 'B1', 'B2', 'C1'].map(lv => `<option${lv === levelFilter ? ' selected' : ''}>${lv}</option>`).join('')}</select></label></div>
    <div class="speaking-curriculum-heading"><div><h2>Choose a ${escapeHtml(learnerLevel)} lesson</h2><p>Practise longer answers, precise vocabulary, negotiation, discussion, and natural self-correction.</p></div><span id="speaking-result-count"></span></div>
    <div class="speaking-lesson-grid" id="speaking-lesson-grid"></div>
    <section class="free-conversation-card"><div class="free-chat-icon"><i class="fa-solid fa-comment-dots"></i><i class="fa-solid fa-comment"></i></div><div><span>${escapeHtml(learnerLevel)} open practice</span><h2>Free conversation</h2><p>Choose any topic; Mira will expect detailed answers, follow-up reasoning, and natural paraphrasing.</p><div class="free-topic-pills"><span>Current events</span><span>Work and study</span><span>Culture</span><span>Surprise me</span></div></div><button id="start-free-conversation">Start free chat <i class="fa-solid fa-wave-square"></i></button></section>
    <aside class="speaking-privacy-note"><i class="fa-solid fa-shield-halved"></i><div><strong>Your privacy matters</strong><p>Gemini connects only after you press Start. Your key stays on this device; model preferences join your Drive backup when sync is enabled.</p></div></aside>
  </section>`;
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  on(container, '#speaking-continue', 'click', () => renderLessonPreview(container, lastLesson.id, onNavigate));
  on(container, '#start-free-conversation', 'click', () => renderLessonPreview(container, FREE_CONVERSATION_LESSON.id, onNavigate));
  on(container, '#speaking-settings', 'click', () => navigate('settings', onNavigate));
  onAll(container, '[data-speaking-category]', 'click', btn => { categoryFilter = btn.dataset.speakingCategory; container.querySelectorAll('[data-speaking-category]').forEach(el => el.classList.toggle('active', el === btn)); renderLessons(); });
  on(container, '#speaking-level', 'change', e => {
    levelFilter = e.target.value; if (levelFilter === 'all') return renderLessons();
    progress.level = levelFilter; progress.lastLessonId = SPEAKING_LESSONS.find(l => l.level === levelFilter && !completed.has(l.id))?.id || SPEAKING_LESSONS.find(l => l.level === levelFilter)?.id || progress.lastLessonId;
    writeProgress(progress); renderCatalog(container, onNavigate);
  });
  renderLessons();
}

function renderLessonPreview(container, lessonId, onNavigate) {
  const lesson = getSpeakingLesson(lessonId); if (!lesson) return renderCatalog(container, onNavigate);
  const cat = CATEGORY_BY_ID.get(lesson.category), progress = readProgress();
  const vocabTargets = selectSpeakingTargets(getActivePracticeWords(driveSync), { limit: 3, lesson, settings: ensureDailyStudyPlan(driveSync) });
  const phraseTargets = selectPhrasesForLesson(lesson, progress, { limit: 2 });
  container.innerHTML = `<section class="full-view-stack speaking-preview-shell"><button class="speaking-back" id="lesson-back"><i class="fa-solid fa-arrow-left"></i> All lessons</button><div class="speaking-preview-card"><div class="preview-main"><div class="preview-lesson-icon ${cat?.tone || 'green'}"><i class="fa-solid ${cat?.icon || 'fa-microphone-lines'}"></i></div><span class="eyebrow">${escapeHtml(cat?.label || 'Open practice')} · ${escapeHtml(lesson.level)}</span><h1>${escapeHtml(lesson.title)}</h1><p class="preview-goal">${escapeHtml(lesson.goal)}</p><div class="role-play-box"><i class="fa-solid fa-masks-theater"></i><div><strong>Your role</strong><span>${escapeHtml(lesson.learnerRole)}</span></div><i class="fa-solid fa-arrow-right"></i><div><strong>Mira’s role</strong><span>${escapeHtml(lesson.coachRole)}</span></div></div>${vocabTargets.length ? `<div class="speaking-vocabulary-targets"><span>Words to activate</span><div>${vocabTargets.map(w => `<button type="button" title="${escapeHtml(definitionForLearning(w))}">${escapeHtml(w.word)}</button>`).join('')}</div><small>Mira will create natural openings for these words without giving them away.</small></div>` : ''}<div class="target-phrases phrase-learning-preview"><div class="phrase-preview-heading"><span>Expressions you’ll remember</span><small>Meaning first → recall later → reuse near the end</small></div>${phraseTargets.map(t => `<article><div><strong>${escapeHtml(t.text)}</strong><em>${escapeHtml(phraseLearningStatus(t, progress).label)}</em></div><p lang="${getTranslationLanguage()}">${escapeHtml(phraseMeaningHint(t))}</p><small>“${escapeHtml(t.example)}”</small></article>`).join('')}</div><div class="preview-actions"><button class="btn-green-solid start-live-lesson" id="start-live-lesson"><i class="fa-solid fa-microphone"></i> ${getGeminiKey() ? 'Start live lesson' : 'Set up Gemini to start'}</button><button class="status-pill offline" id="cant-speak-now"><i class="fa-solid fa-keyboard"></i> Can’t speak now</button><span><i class="fa-regular fa-clock"></i> About ${lesson.duration} minutes</span></div></div><aside class="preview-side lesson-plan-side"><div class="preview-orb-wrap">${orbHtml('preview')}</div><h2>Your lesson plan</h2><ol class="lesson-plan-list">${getLessonPlan(lesson).map(s => `<li><b>${escapeHtml(s.phase)}</b><span>${escapeHtml(s.detail)}</span></li>`).join('')}</ol><p class="mic-privacy"><i class="fa-solid fa-lock"></i> Your microphone starts only after you press Start and allow access.</p></aside></div></section>`;
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  on(container, '#lesson-back', 'click', () => renderCatalog(container, onNavigate));
  on(container, '#start-live-lesson', 'click', () => { if (!getGeminiKey()) return navigate('settings', onNavigate); recordModeWordSelections(driveSync, vocabTargets, { mode: 'speaking' }); startLiveLesson(container, lesson, vocabTargets, phraseTargets, onNavigate); });
  on(container, '#cant-speak-now', 'click', () => navigate('useit', onNavigate));
}

async function startLiveLesson(container, lesson, vocabTargets, phraseTargets, onNavigate) {
  if (activeSession) await activeSession.disconnect();
  const session = activeSession = new GeminiLiveSession(), transcript = [], startedAt = Date.now(), q = s => container.querySelector(s);
  let status = 'connecting', muted = false, phraseIndex = 0, phraseHidden = false, finishing = false, failed = false;
  const live = () => activeSession === session && !finishing;
  const clearInit = () => { window.clearTimeout(initiativeTimer); initiativeTimer = null; };
  const scheduleInit = () => {
    clearInit(); if (muted || status !== 'listening' || activeSession !== session) return;
    initiativeTimer = window.setTimeout(() => { if (!muted && status === 'listening' && activeSession === session && session.sendText(buildCoachInitiativeCue(lesson, 'silence', phraseTargets))) updateStatus('helping'); }, COACH_SILENCE_MS);
  };
  const updateStatus = next => {
    status = next;
    const labels = { connecting: 'Connecting securely…', ready: 'Preparing microphone…', listening: `Your turn — ${COACH} is listening`, speaking: `${COACH}’s turn — listening is paused`, helping: `${COACH} is helping you continue…`, muted: 'Microphone paused', closed: 'Lesson ended' };
    const cues = { speaking: `Want to answer now? Start speaking to interrupt, or tap Stop ${COACH}.`, listening: `Speak now. ${COACH} will wait until your turn is complete.`, muted: 'Unmute when you are ready to take your turn.' };
    if (q('#live-status-label')) q('#live-status-label').textContent = labels[status] || status;
    if (q('#live-turn-cue')) q('#live-turn-cue').textContent = cues[status] || 'Setting up clear turn-by-turn audio…';
    if (q('#interrupt-live-coach')) q('#interrupt-live-coach').hidden = status !== 'speaking';
    if (q('#speaking-orb')) q('#speaking-orb').className = `speaking-orb ${status}`;
    if (['speaking', 'muted', 'closed'].includes(status)) clearInit(); else if (status === 'listening') scheduleInit();
  };
  const renderTranscript = () => {
    const list = q('#live-transcript'); if (!list) return;
    list.innerHTML = transcriptHtml(transcript, '<div class="transcript-empty"><i class="fa-solid fa-wave-square"></i><span>Your live transcript will appear here.</span></div>');
    list.scrollTop = list.scrollHeight;
    const turns = transcript.filter(e => e.role === 'learner' && e.text?.trim()).length;
    if (phraseTargets.length && turns >= 2 && turns % 2 === 0) phraseIndex = Math.min(phraseTargets.length - 1, Math.floor(turns / 2));
    const t = phraseTargets[phraseIndex];
    if (t && q('#live-target-phrase')) q('#live-target-phrase').textContent = phraseHidden ? 'Say it from memory…' : t.text;
    if (t && q('#live-target-meaning')) q('#live-target-meaning').textContent = phraseMeaningHint(t);
    if (q('#live-phrase-stage')) q('#live-phrase-stage').textContent = turns < 2 ? 'Meet it in context' : turns < 5 ? 'Recall after a delay' : 'Reuse it once more';
  };

  container.innerHTML = `<section class="speaking-live-shell" aria-labelledby="live-lesson-title"><header class="live-header"><button id="live-back" class="speaking-back"><i class="fa-solid fa-chevron-left"></i> Leave</button><div><span>Live lesson</span><h1 id="live-lesson-title">${escapeHtml(lesson.title)}</h1></div><time id="live-timer">00:00</time></header><div class="live-stage"><main class="live-coach-panel"><div class="live-status-pill"><i></i><span id="live-status-label">Connecting securely…</span></div>${orbHtml('connecting')}<div class="coach-identity"><strong>${COACH}</strong><span>Your AI speaking coach</span></div><p class="live-prompt">${escapeHtml(lesson.goal)}</p><p class="live-turn-cue" id="live-turn-cue" aria-live="polite">Setting up clear turn-by-turn audio…</p><div class="live-controls"><button id="interrupt-live-coach" class="live-control interrupt" hidden><i class="fa-solid fa-hand"></i><span>Stop ${COACH}</span></button><button id="toggle-live-mic" class="live-control"><i class="fa-solid fa-microphone"></i><span>Mute</span></button><button id="end-live-lesson" class="end-lesson-button"><i class="fa-solid fa-stop"></i><span>End lesson</span></button></div><form id="live-text-fallback" class="live-text-fallback"><input id="live-text-input" lang="en" aria-label="Typed reply to Mira" placeholder="Or type a reply" autocomplete="off" autocapitalize="sentences" enterkeyhint="send"><button aria-label="Send typed reply"><i class="fa-solid fa-paper-plane"></i></button></form></main><aside class="live-side-panel"><div class="live-goal-card"><span>Lesson goal</span><p>${escapeHtml(lesson.goal)}</p></div>${vocabTargets.length ? `<div class="live-vocabulary-card"><span>Scenario-matched words</span><div>${vocabTargets.map(w => `<b>${escapeHtml(w.word)}</b>`).join('')}</div></div>` : ''}<div class="live-plan-card"><span>Today’s route</span><ol>${getLessonPlan(lesson).map(s => `<li>${escapeHtml(s.phase)}</li>`).join('')}</ol></div><div class="live-phrase-card"><div><span id="live-phrase-stage">Meet it in context</span><small>${phraseIndex + 1} of ${phraseTargets.length}</small></div><strong id="live-target-phrase">${escapeHtml(phraseTargets[0]?.text || '')}</strong><p id="live-target-meaning" lang="${getTranslationLanguage()}">${escapeHtml(phraseMeaningHint(phraseTargets[0]))}</p><div><button id="hide-live-phrase">Hide & recall <i class="fa-solid fa-eye-slash"></i></button><button id="next-live-phrase">Next expression <i class="fa-solid fa-rotate"></i></button></div></div><div class="live-transcript-card"><div><span>Live transcript</span><small>Generated by Gemini</small></div><div id="live-transcript" class="live-transcript" aria-live="polite"></div></div></aside></div></section>`;
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' }); renderTranscript();

  session.addEventListener('status', e => { if (live()) updateStatus(e.detail); });
  session.addEventListener('level', e => { if (live()) { q('#speaking-orb')?.style.setProperty('--voice-level', Math.max(.15, e.detail)); if (e.detail > .08 && !muted && status === 'listening') scheduleInit(); } });
  session.addEventListener('transcript', e => { if (live()) { mergeTranscript(transcript, e.detail.role, e.detail.text); renderTranscript(); } });
  session.addEventListener('turncomplete', scheduleInit);
  session.addEventListener('error', e => { if (live()) showLiveError(container, e.detail?.message || 'The live connection stopped.', () => navigate('settings', onNavigate)); });

  sessionTimer = window.setInterval(() => { const s = Math.floor((Date.now() - startedAt) / 1000); if (q('#live-timer')) q('#live-timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }, 1000);
  on(container, '#toggle-live-mic', 'click', e => { muted = !muted; session.setMuted(muted); muted ? clearInit() : scheduleInit(); e.currentTarget.classList.toggle('muted', muted); e.currentTarget.innerHTML = `<i class="fa-solid ${muted ? 'fa-microphone-slash' : 'fa-microphone'}"></i><span>${muted ? 'Unmute' : 'Mute'}</span>`; });
  on(container, '#interrupt-live-coach', 'click', () => session.interruptOutput('button'));
  on(container, '#hide-live-phrase', 'click', e => { phraseHidden = !phraseHidden; q('#live-target-phrase').textContent = phraseHidden ? 'Say it from memory…' : phraseTargets[phraseIndex].text; e.currentTarget.innerHTML = phraseHidden ? 'Reveal <i class="fa-solid fa-eye"></i>' : 'Hide & recall <i class="fa-solid fa-eye-slash"></i>'; });
  on(container, '#next-live-phrase', 'click', () => { phraseIndex = (phraseIndex + 1) % phraseTargets.length; phraseHidden = false; q('#live-target-phrase').textContent = phraseTargets[phraseIndex].text; q('#live-target-meaning').textContent = phraseMeaningHint(phraseTargets[phraseIndex]); q('#hide-live-phrase').innerHTML = 'Hide & recall <i class="fa-solid fa-eye-slash"></i>'; });
  on(container, '#live-text-fallback', 'submit', e => { e.preventDefault(); const inp = q('#live-text-input'), t = inp.value.trim(); if (t && session.sendText(t)) { clearInit(); mergeTranscript(transcript, 'learner', t); renderTranscript(); inp.value = ''; } });
  const finish = async () => {
    if (failed) return renderLessonPreview(container, lesson.id, onNavigate);
    if (finishing) return; finishing = true; clearInit(); window.clearInterval(sessionTimer); sessionTimer = null;
    await session.disconnect(); if (activeSession !== session) return; activeSession = null;
    if (!transcript.some(e => e.role === 'learner' && e.text?.trim())) return renderLessonPreview(container, lesson.id, onNavigate);
    completeSpeakingLesson(container, lesson, vocabTargets, phraseTargets, transcript, Math.max(1, Math.round((Date.now() - startedAt) / 60000)), onNavigate);
  };
  on(container, '#end-live-lesson', 'click', finish); on(container, '#live-back', 'click', finish);
  try {
    await session.startMicrophone(); if (!live()) return;
    await session.prepareAudioOutput(); if (!live()) return;
    await session.connect({ apiKey: getGeminiKey(), model: getGeminiSettings().liveModel, instruction: speakingInstruction(lesson, phraseTargets, vocabTargets) });
    if (!live()) return;
    session.sendText(buildCoachInitiativeCue(lesson, 'start', phraseTargets)); scheduleInit();
  } catch (err) {
    if (!live()) return; clearInit(); window.clearInterval(sessionTimer); sessionTimer = null; await session.disconnect().catch(() => {});
    if (activeSession !== session) return; activeSession = null; failed = true;
    showLiveError(container, err.message, () => navigate('settings', onNavigate));
  }
}

function showLiveError(container, message, onSetup) {
  const q = s => container.querySelector(s), panel = q('.live-coach-panel');
  panel?.classList.add('has-live-error'); panel?.querySelector('.live-error')?.remove();
  panel?.insertAdjacentHTML('beforeend', `<div class="live-error" role="alert"><i class="fa-solid fa-circle-exclamation"></i><div><strong>Live lesson could not start</strong><span>${escapeHtml(message)}</span></div><button id="live-error-setup">Check setup</button></div>`);
  if (q('#live-status-label')) q('#live-status-label').textContent = 'Connection needs attention';
  if (q('#live-turn-cue')) q('#live-turn-cue').textContent = 'Check setup, then start the lesson again.';
  if (q('#toggle-live-mic')) q('#toggle-live-mic').disabled = true;
  if (q('#end-live-lesson')) q('#end-live-lesson').innerHTML = '<i class="fa-solid fa-arrow-left"></i><span>Back to lesson</span>';
  q('#speaking-orb')?.classList.add('error'); on(container, '#live-error-setup', 'click', onSetup);
}

function completeSpeakingLesson(container, lesson, vocabTargets, phraseTargets, transcript, minutes, onNavigate) {
  const progress = readProgress();
  progress.completed = [...new Set([...(progress.completed || []), lesson.id])]; progress.lastLessonId = lesson.id; progress.lastCompletedAt = new Date().toISOString();
  const phrasePractice = recordPhrasePractice(progress, phraseTargets, transcript);
  progress.phraseProgress = phrasePractice.phraseProgress; writeProgress(progress); recordSpeakingStats({ minutes });
  const turns = transcript.filter(e => e.role === 'learner' && e.text?.trim()).length; if (turns > 0) driveSync.recordReview();
  const used = detectUsedPhrases(phraseTargets, transcript), highlights = speakingSessionHighlights(transcript, storeSpeakingActivations(vocabTargets, transcript, driveSync)), allPhrases = lessonPhraseLibraryEntries(lesson);
  let savedCount = 0, saveErr = '';
  try { savedCount = saveLessonPhrasesToLibrary(lesson, driveSync).saved.length; } catch (err) { saveErr = err instanceof Error ? err.message : String(err); }
  const interval = used.length ? (phrasePractice.results.find(r => r.target.progressId === used[0].progressId)?.intervalDays || 1) : 0;
  container.innerHTML = `<section class="speaking-summary-shell"><div class="speaking-summary-card"><div class="summary-celebration" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><span><i class="fa-solid fa-check"></i></span></div><span class="eyebrow">Lesson complete</span><h1>Nice work — you showed up and spoke.</h1><p>${escapeHtml(lesson.title)} is now part of your speaking progress.</p><div class="summary-metrics"><div><strong>${minutes}</strong><span>minutes</span></div><div><strong>${turns}</strong><span>your turns</span></div><div><strong>${used.length}/${phraseTargets.length}</strong><span>expressions recalled</span></div></div>${vocabTargets.length ? `<div class="speaking-activation-summary"><div><span>Activated</span><strong>${highlights.used.length ? highlights.used.map(w => escapeHtml(w.word)).join(' · ') : 'None yet'}</strong></div><div><span>Try next time</span><strong>${highlights.unused.length ? highlights.unused.map(w => escapeHtml(w.word)).join(' · ') : 'All target words used'}</strong></div></div>` : ''}${highlights.strongest.length ? `<div class="summary-strong-responses"><span>Your strongest response${highlights.strongest.length > 1 ? 's' : ''}</span>${highlights.strongest.map(t => `<blockquote>“${escapeHtml(t)}”</blockquote>`).join('')}</div>` : ''}<div class="speaking-library-save ${saveErr ? 'error' : ''}"><i class="fa-solid ${saveErr ? 'fa-circle-exclamation' : 'fa-book-bookmark'}"></i><div><strong>${saveErr ? 'The lesson phrases could not be saved' : `${allPhrases.length} lesson expressions are in your Library`}</strong><p>${saveErr ? escapeHtml(saveErr) : savedCount ? `${savedCount} new expression${savedCount === 1 ? '' : 's'} added with ${savedCount === 1 ? 'its' : 'their'} idiomatic ${savedCount === 1 ? 'meaning' : 'meanings'}.` : allPhrases.length ? 'They were already saved, so no duplicates were created.' : 'No target phrases were detected in your replies. Practise them again to add them to your Library.'}</p></div></div><div class="summary-takeaway"><i class="fa-solid fa-lightbulb"></i><div><strong>${used.length ? `Next recall in ${interval} day${interval === 1 ? '' : 's'}` : 'This expression returns tomorrow'}</strong><p>${escapeHtml((used[0] || phraseTargets[0])?.text || '')}</p></div></div><div class="summary-actions"><button class="btn-green-solid" id="summary-again">Practice again</button><button class="status-pill offline" id="summary-lessons">All lessons</button></div></div><div class="summary-transcript spec-card"><div class="card-header-bar"><div class="card-tag"><i class="fa-solid fa-align-left"></i> Session transcript</div><span>${transcript.length} turns</span></div>${transcriptHtml(transcript, '<p class="summary-empty">No transcript was received. You still completed the practice session.</p>')}</div></section>`;
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  on(container, '#summary-again', 'click', () => renderLessonPreview(container, lesson.id, onNavigate));
  on(container, '#summary-lessons', 'click', () => renderCatalog(container, onNavigate));
}

export async function teardownSpeakingMode() {
  window.clearTimeout(initiativeTimer); initiativeTimer = null; window.clearInterval(sessionTimer); sessionTimer = null;
  const s = activeSession; activeSession = null; if (s) await s.disconnect();
}
export const renderSpeakingMode = (container, onNavigate) => renderCatalog(container, onNavigate);
export { mergeTranscript, readProgress };
