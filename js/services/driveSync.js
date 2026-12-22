// Local-first vocabulary persistence with reinstall-safe Google Drive backup.
import { mergeFsrsConfig, replayWordFsrsHistory } from './srsEngine.js?v=18908';
import { ReviewHistoryStore, indexReviewEvents, mergeReviewEvents, normalizeReviewHistorySources, reviewEventsForWord, reviewHistoryIdentity, reviewHistorySources, withReviewHistorySources } from './reviewHistory.js';
import { ImageLearningHistoryStore, mergeImageEvents, IMAGE_HISTORY_CHUNK } from './imageLearningHistory.js';
import { LEGACY_CLIP_TAG } from '../ml/clipConfig.js';
import { mergeImageLearning } from './imagePreferences.js';
import { getGeminiBackupRecord, restoreGeminiBackupRecord, sanitizeGeminiBackupRecord } from './geminiSettings.js?v=18908';
import { getImageProviderBackupRecord, restoreImageProviderBackupRecord, sanitizeImageProviderBackupRecord } from './imageSearch.js?v=18908';
import { activityByDevice, aggregateActivity, autoApplyStreakFreezes, bankedStreakFreezes, currentStudyStats, isStreakMilestone, longestStreakFromActivity, mergeActivityByDevice, mergeStreakTargets, targetsForToday, normalizedActivity, normalizedDateList, shouldAwardStreakFreeze, streakFromActivity } from './studyActivity.js';
import { backupFileBridge, emptyBackup, readBackupFile } from './backupFile.js';
import { localDateKey } from '../utils/dates.js';
import { safeImageUrl, safeImageSourceUrl } from '../utils/imageUrls.js';
import { getCourseDefinition, isCourseId } from '../data/courses.js';
import { normalizeTranslationLanguage } from './translationSettings.js';
import { normalizeWordPracticeStats } from './wordSelection.js?v=18908';
import { areSensesNearDuplicate, normalizeMeaningSupport, normalizeGroupedSenses, originalSenses, sourceDefinitionFingerprint } from './learningDefinitions.js?v=18908';

export const GOOGLE_WEB_CLIENT_ID = '23308644025-div17rqsfbtgihgf7saoaobcjs4n9h5h.apps.googleusercontent.com';
export const DRIVE_SYNC_MIN_INTERVAL_MS = 12_000, DRIVE_SYNC_DEBOUNCE_MS = 300, DRIVE_REMOTE_REFRESH_MS = 12_000;
export const backgroundSyncDelay = (lastSyncAt, now = Date.now()) => Math.max(DRIVE_SYNC_DEBOUNCE_MS, DRIVE_SYNC_MIN_INTERVAL_MS - Math.max(0, Number(now) - Number(lastSyncAt || 0)));
export const shouldPullFromDrive = (lastSyncAt, now = Date.now(), { resumed = false } = {}) => Math.max(0, Number(now) - Number(lastSyncAt || 0)) >= (resumed ? 2_000 : DRIVE_REMOTE_REFRESH_MS);

const KEYS = { dirty: 'keepvocab_drive_dirty', words: 'keepvocab_words_db', notebooks: 'keepvocab_notebooks_db', settings: 'keepvocab_settings', auth: 'keepvocab_drive_auth', token: 'keepvocab_drive_token', tombstones: 'keepvocab_drive_tombstones', deviceId: 'keepvocab_device_id' };
const DRIVE_API = 'https://www.googleapis.com/drive/v3', DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file', BACKUP_FOLDER = 'KeepVocab Dictionary Backup', BACKUP_PROP = 'keepVocabBackup';
const SCHEMA_VERSION = 2, TOKEN_BUFFER_MS = 30_000, REFRESH_LEAD_MS = 5 * 60_000, GIS_TIMEOUT_MS = 6_000;
const LEARNING_FIELDS = ['box', 'mastered', 'srs', 'nextReviewDate', 'lastReviewedAt', 'mastery', 'mistakes', 'productiveSamples', 'lastExerciseResult', 'practiceStats'];
const COURSE_SCOPED_KEYS = ['activeNotebook', 'dailyGoal', 'practiceSessionSize', 'dailyStreak', 'longestStreak', 'streakTargets', 'streakFreezeDates', 'streakFreezeAwards', 'lastReviewDate', 'reviewsToday', 'reviewsDate', 'reviewActivity', 'exerciseActivityByDevice', 'learningStats', 'speakingProgress', 'reminderEnabled', 'reminderExplicitlyDisabled', 'smartReminderEnabled', 'streakReminderEnabled', 'reminderTime', 'reviewStartMoments', 'practicePreferenceUpdatedAt'];
const PRACTICE_PREF_KEYS = ['dailyGoal', 'practiceSessionSize'], STAT_MAX_KEYS = ['totalExercises', 'correctExercises', 'sessionsCompleted', 'weakWordsImproved', 'productiveUses', 'speakingMinutes', 'speakingSessions'];
const RETIRED_KEYS = new Set(['lessonProgress', 'lessonAttempts', 'completedNodeIds', 'canDoEvidence', 'phraseProgress', 'activeLessonId']);
const WORD_STR_FIELDS = ['word', 'phonetic', 'partOfSpeech', 'definition', 'sourceDefinition', 'sourceFingerprint', 'usageNote', 'explanationSource', 'explanationModel', 'example', 'lemma', 'translation', 'translationLanguage', 'exampleSourceUrl', 'exampleAttribution', 'exampleLicense', 'audioUrl', 'imageUrl', 'imageSourceUrl', 'imageAttribution', 'imageLicense', 'imageSearchQuery', 'imageCustomConcept', 'imageKind', 'imageGeneratedModel', 'imageGeneratedAt', 'imageGeneratedPrompt'];
const CRED_KEY_RE = /^(?:api[_-]?key|pexels[_-]?api[_-]?key|gemini[_-]?api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)$/i, CYRILLIC_RE = /[А-Яа-яІіЇїЄєҐґ]/u;

const getNativeDriveAuth = () => { const c = globalThis.Capacitor; return c?.getPlatform?.() === 'android' ? (c.Plugins?.DriveAuth || (typeof c.registerPlugin === 'function' ? c.registerPlugin('DriveAuth') : null)) : null; };
export const usesNativeGoogleAuthorization = () => Boolean(getNativeDriveAuth());
export const getCurrentMonthNotebookTitle = (d = new Date()) => `${d.toLocaleString('en-US', { month: 'long' })} ${d.getFullYear()} Vocabulary`;

const monthYearOf = v => { const d = v ? new Date(v) : new Date(); return (Number.isNaN(d.getTime()) ? new Date() : d).toLocaleString('en-US', { month: 'long', year: 'numeric' }); };
const safeJson = (raw, fb) => { try { return JSON.parse(raw) ?? fb; } catch { return fb; } };
const dispatchEvt = (name, detail) => { if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') globalThis.dispatchEvent(new CustomEvent(name, { detail })); };
const notifyStreakProtection = (streak, appliedDates) => { if (appliedDates.length) dispatchEvt('keepvocab:streak-protected', { streak, appliedDates }); };
const validIso = (v, fb = new Date().toISOString()) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : fb; };
const isoOrEmpty = t => (t ? new Date(t).toISOString() : '');
const recTs = r => Date.parse(r?.updatedAt || r?.lastReviewedAt || r?.createdAt || 0) || 0;
const newestTs = (...vals) => Math.max(0, ...vals.map(v => Date.parse(v || '') || 0));
const learnTs = w => newestTs(w?.practiceStats?.lastAnsweredAt, w?.practiceStats?.lastUnaidedRecallAt, w?.lastReviewedAt, w?.lastExerciseResult?.occurredAt, w?.mastery?.lastPracticedAt);
const cleanWord = v => String(v || '').trim().replace(/^[\s\-–—•*☐☑✅📌]+/, '').trim();
const cleanSense = v => String(v || '').trim().toLowerCase().replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const cleanPos = (v, fb = 'unknown') => String(v || fb).trim().toLowerCase();
const senseIdentity = w => [w.courseId || 'english', w.monthYear, w.word, w.partOfSpeech || 'unknown', cleanSense(w.sourceDefinition || w.definition)].join('|').toLowerCase();
const semanticIdentity = w => JSON.stringify([w.word, w.partOfSpeech, w.sourceDefinition || w.definition].map(v => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ')));
const slugOf = parts => parts.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90);
const makeSenseId = (w, p, d) => `sense-${slugOf([w, p, cleanSense(d)]) || Date.now()}`;
const makeWordId = (w, my, p = 'unknown', d = '') => `w-${slugOf([my, w, p, cleanSense(d)]) || Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const sortById = list => [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
const dataSig = (words, tombs) => JSON.stringify({ words: sortById(words), tombstones: sortById(tombs) });
const arrOf = v => (Array.isArray(v) ? v : []);
const concatArr = (a, b) => [...arrOf(a), ...arrOf(b)];
const makeTombstone = (w, deletedAt, extra = {}) => ({ id: w.id, senseId: w.senseId || '', monthYear: w.monthYear, deletedAt, ...extra });
const copyLearningFields = (target, source) => { for (const f of LEARNING_FIELDS) { if (Object.hasOwn(source, f)) target[f] = source[f]; else delete target[f]; } };
const inferTranslationLang = (tr, lang, fb = null) => (!tr ? 'en' : ['en', 'uk'].includes(lang) ? lang : fb !== null ? (fb || 'en') : CYRILLIC_RE.test(tr) ? 'uk' : 'en');
const withoutDriveCredentials = v => (Array.isArray(v) ? v.map(withoutDriveCredentials) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !CRED_KEY_RE.test(k)).map(([k, e]) => [k, withoutDriveCredentials(e)])) : v);

function uniqStrings(arr, { lower = false, max = Infinity, maxLen = Infinity, strOnly = false, trim = true } = {}) {
  const out = [];
  for (const item of arrOf(arr)) {
    if (strOnly && typeof item !== 'string') continue;
    let s = String(item ?? '');
    if (trim) s = s.trim();
    if (lower) s = s.toLowerCase();
    if (s && s.length <= maxLen && !out.includes(s)) { out.push(s); if (out.length >= max) break; }
  }
  return out;
}

function normalizeImageFeedback(fb, fallbackUpdatedAt = null) {
  if (!fb || typeof fb !== 'object') return undefined;
  return { rejectedUrls: uniqStrings(fb.rejectedUrls, { trim: false, max: 80 }), goodUrls: uniqStrings(fb.goodUrls, { trim: false, max: 40 }), preferredConcepts: uniqStrings(fb.preferredConcepts, { trim: false, max: 20 }), senseFingerprint: String(fb.senseFingerprint || ''), updatedAt: fb.updatedAt || fallbackUpdatedAt };
}

function normalizeImageScenes(v) {
  if (!v || typeof v !== 'object' || Number(v.version) !== 1 || !v.fingerprint || !v.generatorVersion || !Array.isArray(v.scenes)) return undefined;
  const scenes = uniqStrings(v.scenes, { strOnly: true, max: 3, maxLen: 180 });
  if (!scenes.length || !['object', 'curated', 'gemini'].includes(v.source)) return undefined;
  const contrasts = uniqStrings(v.contrasts, { strOnly: true, max: 3, maxLen: 180 });
  return { version: 1, generatorVersion: String(v.generatorVersion || ''), fingerprint: String(v.fingerprint), source: v.source, scenes, ...(contrasts.length ? { contrasts } : {}), generatedAt: validIso(v.generatedAt) };
}

// --- Course profiles (folded from courseProfiles.js) ---
const prefTimes = p => (p?.practicePreferenceUpdatedAt && typeof p.practicePreferenceUpdatedAt === 'object' && !Array.isArray(p.practicePreferenceUpdatedAt) ? p.practicePreferenceUpdatedAt : {});
const copyScoped = src => Object.fromEntries(COURSE_SCOPED_KEYS.filter(k => Object.hasOwn(src || {}, k)).map(k => [k, src[k]]));
function stampPracticePreferences(prev = {}, patch = {}, ts = new Date().toISOString()) {
  const changed = PRACTICE_PREF_KEYS.filter(k => Object.hasOwn(patch, k) && Number(patch[k]) !== Number(prev[k]));
  return changed.length ? { ...patch, practicePreferenceUpdatedAt: { ...prefTimes(prev), ...Object.fromEntries(changed.map(k => [k, ts])) } } : patch;
}

function defaultCourseProfile(courseId, seed = {}) {
  const course = getCourseDefinition(courseId), c = copyScoped(seed), disabled = c.reminderExplicitlyDisabled === true;
  return {
    courseId: course.id, updatedAt: seed.updatedAt || null, practiceSessionSize: 20, dailyStreak: 0, longestStreak: 0,
    streakFreezeDates: [], streakFreezeAwards: [], lastReviewDate: null, reviewsToday: 0, reviewsDate: null,
    reviewActivity: {}, exerciseActivityByDevice: {}, learningStats: {}, speakingProgress: {}, ...c,
    dailyGoal: Number.isFinite(Number(c.dailyGoal)) && Number(c.dailyGoal) >= 1 ? c.dailyGoal : course.dailyGoal,
    reminderEnabled: disabled ? false : (typeof c.reminderEnabled === 'boolean' ? c.reminderEnabled : true), reminderExplicitlyDisabled: disabled,
    smartReminderEnabled: typeof c.smartReminderEnabled === 'boolean' ? c.smartReminderEnabled : true,
    streakReminderEnabled: typeof c.streakReminderEnabled === 'boolean' ? c.streakReminderEnabled : true,
    reminderTime: /^\d{2}:\d{2}$/.test(String(c.reminderTime || '')) ? c.reminderTime : '19:00',
    reviewStartMoments: Array.isArray(c.reviewStartMoments) ? c.reviewStartMoments : []
  };
}

function migrateCourseSettings(settings = {}) {
  const globals = Object.fromEntries(Object.entries(settings).filter(([k]) => !RETIRED_KEYS.has(k)));
  const seed = settings.courseProfiles?.english || (!settings.activeCourseId || settings.activeCourseId === 'english' ? settings : {});
  const profile = defaultCourseProfile('english', seed);
  return { ...globals, ...copyScoped(profile), activeCourseId: 'english', translationLanguage: normalizeTranslationLanguage(settings.translationLanguage), courseProfiles: { english: profile } };
}

function updateActiveCourseSettings(settings = {}, patch = {}) {
  const migrated = migrateCourseSettings(settings), ts = patch.updatedAt || new Date().toISOString();
  const norm = { ...stampPracticePreferences(migrated.courseProfiles.english, patch, ts), ...(Object.hasOwn(patch, 'reminderEnabled') ? { reminderExplicitlyDisabled: patch.reminderEnabled === false } : {}) };
  return migrateCourseSettings({ ...migrated, ...norm, courseProfiles: { english: { ...migrated.courseProfiles.english, ...copyScoped(norm), updatedAt: ts } } });
}

function mergeSpeakingProgress(lp, rp) {
  const l = lp.speakingProgress || {}, r = rp.speakingProgress || {};
  const lt = Date.parse(l.updatedAt || lp.updatedAt || l.lastCompletedAt || '') || 0, rt = Date.parse(r.updatedAt || rp.updatedAt || r.lastCompletedAt || '') || 0;
  const useR = !Object.keys(l).length || (Object.keys(r).length && rt > lt), merged = useR ? { ...l, ...r } : { ...r, ...l };
  if (Array.isArray(l.completed) || Array.isArray(r.completed)) merged.completed = [...new Set(useR ? concatArr(r.completed, l.completed) : concatArr(l.completed, r.completed))];
  if ((Date.parse(r.lastCompletedAt || '') || 0) > (Date.parse(l.lastCompletedAt || '') || 0)) merged.lastCompletedAt = r.lastCompletedAt;
  else if (l.lastCompletedAt) merged.lastCompletedAt = l.lastCompletedAt;
  if (l.phraseProgress || r.phraseProgress) {
    const phrases = { ...(l.phraseProgress || {}) };
    for (const [id, prog] of Object.entries(r.phraseProgress || {})) {
      const prev = phrases[id];
      if (!prev) { phrases[id] = prog; continue; }
      const rNew = (Date.parse(prog.lastPracticedAt || prog.updatedAt || '') || 0) > (Date.parse(prev.lastPracticedAt || prev.updatedAt || '') || 0);
      phrases[id] = { ...(rNew ? prev : prog), ...(rNew ? prog : prev), exposures: Math.max(Number(prev.exposures) || 0, Number(prog.exposures) || 0), successes: Math.max(Number(prev.successes) || 0, Number(prog.successes) || 0) };
    }
    merged.phraseProgress = phrases;
  }
  return merged;
}

function mergeCourseProfiles(localSettings = {}, remoteSettings = {}) {
  const local = migrateCourseSettings(localSettings), remote = migrateCourseSettings(remoteSettings);
  const hasData = raw => Boolean(raw?.courseProfiles?.english) || ((!raw?.activeCourseId || raw.activeCourseId === 'english') && COURSE_SCOPED_KEYS.some(k => Object.hasOwn(raw || {}, k)));
  const lp = local.courseProfiles.english, rp = remote.courseProfiles.english, recTime = v => Date.parse(v?.updatedAt || v?.completedAt || v?.createdAt || 0) || 0;
  const base = !hasData(localSettings) ? rp : !hasData(remoteSettings) ? lp : (recTime(rp) > recTime(lp) ? rp : lp);
  const lt = prefTimes(lp), rt = prefTimes(rp), practicePrefs = { practicePreferenceUpdatedAt: { ...prefTimes(base) } };
  for (const k of PRACTICE_PREF_KEYS) {
    const lTs = Date.parse(lt[k] || '') || 0, rTs = Date.parse(rt[k] || '') || 0;
    if (!lTs && !rTs) continue;
    const win = rTs > lTs ? rp : lp;
    if (Object.hasOwn(win, k)) practicePrefs[k] = win[k];
    practicePrefs.practicePreferenceUpdatedAt[k] = rTs > lTs ? rt[k] : lt[k];
  }
  const ls = lp.learningStats || {}, rs = rp.learningStats || {}, { dailyQuests: _, challengeByDevice: _retired, ...bs } = base.learningStats || {};
  const learningStats = { ...bs, ...Object.fromEntries(STAT_MAX_KEYS.map(k => [k, Math.max(Number(ls[k]) || 0, Number(rs[k]) || 0)])) };
  const byDay = new Map();
  for (const raw of concatArr(lp.reviewStartMoments, rp.reviewStartMoments)) {
    const d = new Date(raw); if (!Number.isNaN(d.getTime())) { const k = localDateKey(d); if (!byDay.has(k) || d < byDay.get(k)) byDay.set(k, d); }
  }
  const exerciseActivityByDevice = mergeActivityByDevice(lp, rp), reviewActivity = aggregateActivity(exerciseActivityByDevice);
  const streakFreezeDates = normalizedDateList(concatArr(lp.streakFreezeDates, rp.streakFreezeDates)), streakFreezeAwards = normalizedDateList(concatArr(lp.streakFreezeAwards, rp.streakFreezeAwards));
  const streakTargets = mergeStreakTargets(lp.streakTargets, rp.streakTargets);
  const longestStreak = Math.max(Number(lp.longestStreak) || 0, Number(rp.longestStreak) || 0);
  const lastReviewDate = Object.keys(reviewActivity).sort().at(-1) || base.lastReviewDate, disabled = base.reminderExplicitlyDisabled === true;
  return migrateCourseSettings({
    ...local, courseProfiles: { english: {
      ...base, ...practicePrefs, reminderEnabled: disabled ? false : Boolean(lp.reminderEnabled || rp.reminderEnabled || base.reminderEnabled), reminderExplicitlyDisabled: disabled,
      reviewStartMoments: [...byDay.values()].sort((a, b) => b - a).slice(0, 45).map(d => d.toISOString()), speakingProgress: mergeSpeakingProgress(lp, rp),
      learningStats, exerciseActivityByDevice, reviewActivity, streakTargets, streakFreezeDates, streakFreezeAwards, longestStreak, lastReviewDate,
      ...currentStudyStats({ ...base, ...practicePrefs, reviewActivity, streakTargets, streakFreezeDates, longestStreak, lastReviewDate })
    } }
  });
}

// --- Word & Tombstone merging ---
function mergeStoredWord(local, remote) {
  const metadata = recTs(remote) > recTs(local) ? remote : local;
  if (local.senseId !== remote.senseId || local.word !== remote.word || local.courseId !== remote.courseId) return metadata;
  const lAt = learnTs(local), rAt = learnTs(remote), learning = rAt === lAt ? metadata : rAt > lAt ? remote : local, merged = { ...metadata };
  copyLearningFields(merged, learning);
  if (local.practiceStats || remote.practiceStats) {
    const stats = normalizeWordPracticeStats(learning), ls = normalizeWordPracticeStats(local), rs = normalizeWordPracticeStats(remote), byMode = { ...stats.byMode };
    for (const mode of new Set([...Object.keys(ls.byMode), ...Object.keys(rs.byMode)])) {
      const l = ls.byMode[mode], r = rs.byMode[mode], selAt = newestTs(l?.lastSelectedAt, r?.lastSelectedAt), selections = Math.max(l?.selections || 0, r?.selections || 0);
      if (byMode[mode] || selAt || selections) byMode[mode] = { ...(byMode[mode] || { attempts: 0, recalled: 0, missed: 0, lastAnsweredAt: '' }), selections, lastSelectedAt: isoOrEmpty(selAt) };
    }
    merged.practiceStats = { ...learning.practiceStats, ...stats, lastUnaidedRecallAt: isoOrEmpty(newestTs(ls.lastUnaidedRecallAt, rs.lastUnaidedRecallAt)), selections: Math.max(ls.selections, rs.selections), lastSelectedAt: isoOrEmpty(newestTs(ls.lastSelectedAt, rs.lastSelectedAt)), byMode };
  }
  return withReviewHistorySources(merged, [local, remote].filter(w => reviewHistoryIdentity(w) === reviewHistoryIdentity(merged)).flatMap(reviewHistorySources));
}

const wordIsDeleted = (w, t) => Boolean(t && (!t.courseId || t.courseId === (w.courseId || 'english')) && (!t.mergedInto || t.sourceFingerprint === sourceDefinitionFingerprint(w)) && Date.parse(t.deletedAt) >= recTs(w));

function mergeTombstone(existing, incoming) {
  if (!existing) return incoming;
  const chosen = Date.parse(incoming.deletedAt) > Date.parse(existing.deletedAt) ? incoming : existing;
  if ((existing.courseId || 'english') !== (incoming.courseId || 'english') || existing.monthYear !== incoming.monthYear) return chosen;
  const deletedSources = normalizeReviewHistorySources(concatArr(existing.deletedSources, incoming.deletedSources));
  return deletedSources.length > 1 ? { ...chosen, deletedSources, courseId: chosen.courseId || 'english' } : chosen;
}

function reconcileMergedMeanings(words, tombstones) {
  const records = [...words.values()], parents = records.map((_, i) => i), owners = new Map(), groups = new Map();
  const root = i => (parents[i] === i ? i : (parents[i] = root(parents[i]))), srcKey = (w, s) => JSON.stringify([w.courseId || 'english', w.monthYear, s.wordId, s.senseId]);
  records.forEach((w, i) => {
    const ctx = JSON.stringify([w.courseId || 'english', w.monthYear, w.word, w.partOfSpeech]);
    for (const s of reviewHistorySources(w)) { const k = JSON.stringify([ctx, s.wordId, s.senseId]); if (owners.has(k)) parents[root(i)] = root(owners.get(k)); else owners.set(k, i); }
  });
  records.forEach((w, i) => { const k = root(i); (groups.get(k) || groups.set(k, []).get(k)).push(w); });
  const deletions = [...tombstones.values()].filter(t => t.deletedSources?.length > 1);
  for (const group of groups.values()) {
    const sources = normalizeReviewHistorySources(group.flatMap(reviewHistorySources)), keys = new Set(sources.map(s => srcKey(group[0], s)));
    const del = deletions.filter(t => t.deletedSources.some(s => keys.has(srcKey(t, s)))).sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt))[0];
    if (del) { for (const w of group) { words.delete(w.id); tombstones.set(w.id, makeTombstone(w, del.deletedAt, { courseId: w.courseId || 'english', deletedSources: normalizeReviewHistorySources([...del.deletedSources, ...sources]) })); } continue; }
    if (group.length < 2) continue;
    const srcIds = new Set(sources.map(s => s.wordId));
    const live = group.filter(w => { const t = tombstones.get(w.id); return !wordIsDeleted(w, t) || (t.mergedInto && srcIds.has(t.mergedInto)); }).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    if (!live.length) continue;
    const target = live[0], learning = [...group].sort((a, b) => learnTs(b) - learnTs(a) || recTs(b) - recTs(a) || String(a.id).localeCompare(String(b.id)))[0], merged = { ...target };
    copyLearningFields(merged, learning);
    merged.sourceDefinitions = [...new Set(group.flatMap(w => [w.sourceDefinition || w.definition, ...arrOf(w.sourceDefinitions)]))].sort();
    merged.groupedSenses = normalizeGroupedSenses([...new Map(group.flatMap(originalSenses).map(s => [JSON.stringify([s.id, s.sourceDefinition || s.definition]), s])).values()]);
    merged.updatedAt = new Date(Math.max(...group.map(recTs))).toISOString();
    const canonical = withReviewHistorySources(merged, sources);
    if (tombstones.get(target.id)?.mergedInto && !tombstones.get(target.id)?.deletedSources?.length) tombstones.delete(target.id);
    for (const w of group) {
      words.delete(w.id); if (w.id === target.id) continue;
      const ex = tombstones.get(w.id);
      if (!ex || ex.mergedInto || !wordIsDeleted(w, ex)) tombstones.set(w.id, makeTombstone(w, new Date(Math.max(recTs(canonical), Date.parse(ex?.deletedAt) || 0)).toISOString(), { courseId: w.courseId || 'english', sourceFingerprint: sourceDefinitionFingerprint(w), mergedInto: target.id }));
    }
    words.set(canonical.id, canonical);
  }
}

export function mergeDriveSettings(localSettings = {}, remoteSettings = {}, { freshInstall = false } = {}) {
  const base = remoteSettings && Object.keys(remoteSettings).length && (freshInstall || recTs(remoteSettings) > recTs(localSettings)) ? remoteSettings : localSettings;
  const mergedCourses = mergeCourseProfiles(freshInstall ? {} : localSettings, remoteSettings);
  return migrateCourseSettings({ ...base, fsrs: mergeFsrsConfig(localSettings.fsrs, remoteSettings.fsrs, base.fsrs), imageLearning: mergeImageLearning(localSettings.imageLearning, remoteSettings.imageLearning), activeCourseId: mergedCourses.activeCourseId, courseProfiles: mergedCourses.courseProfiles });
}

function normalizeStoredWord(c, fallbackMonthYear = null, fallbackSource = 'drive') {
  if (!c || !isCourseId(c.courseId || 'english') || !/^en(?:-|$)/i.test(c.languageCode || 'en')) return null;
  const word = cleanWord(c.word).toLowerCase();
  if (!word || word.length > 100) return null;
  const createdAt = validIso(c.createdAt), monthYear = c.monthYear || fallbackMonthYear || monthYearOf(createdAt);
  const partOfSpeech = cleanPos(c.partOfSpeech), definition = String(c.definition || '').trim(), course = getCourseDefinition(String(c.courseId || 'english'));
  const translation = !c.translationLanguage || ['en', 'uk'].includes(c.translationLanguage) ? String(c.translation || '').trim() : '';
  const norm = {
    ...c, id: String(c.id || makeWordId(word, monthYear, partOfSpeech, definition)), senseId: String(c.senseId || makeSenseId(word, partOfSpeech, c.sourceDefinition || definition)),
    courseId: course.id, languageCode: course.languageCode, translationLanguage: inferTranslationLang(translation, c.translationLanguage), lemma: String(c.lemma || word).trim().toLowerCase(), translation,
    acceptedForms: uniqStrings(Array.isArray(c.acceptedForms) ? c.acceptedForms : [word], { lower: true }), grammaticalTags: uniqStrings(c.grammaticalTags), labels: uniqStrings(c.labels),
    word, phonetic: String(c.phonetic || '').trim(), partOfSpeech, definition: definition || 'Definition not provided.', sourceDefinition: String(c.sourceDefinition || definition).trim(),
    sourceDefinitions: uniqStrings(c.sourceDefinitions), groupedSenses: normalizeGroupedSenses(c.groupedSenses), sourceFingerprint: String(c.sourceFingerprint || ''),
    explanationSource: String(c.explanationSource || ''), explanationModel: String(c.explanationModel || ''), explanationVersion: Number(c.explanationVersion) || 0,
    meaningSupport: normalizeMeaningSupport(c.meaningSupport), usageNote: String(c.usageNote || '').trim(),
    otherDefinitions: arrOf(c.otherDefinitions).filter(v => typeof v === 'string').map(v => v.slice(0, 1500)).slice(0, 8), example: String(c.example || '').trim(),
    imageScenes: normalizeImageScenes(c.imageScenes), imageCustomConcept: String(c.imageCustomConcept || '').trim().slice(0, 160), imageFeedback: normalizeImageFeedback(c.imageFeedback),
    audioUrl: String(c.audioUrl || '').trim(), imageUrl: safeImageUrl(c.imageUrl), imageSourceUrl: safeImageSourceUrl(c.imageSourceUrl),
    notebook: `${monthYear} Vocabulary`, monthYear, box: Number(c.box) >= 1 && Number(c.box) <= 5 ? Number(c.box) : 1,
    nextReviewDate: validIso(c.nextReviewDate, createdAt), mastered: Boolean(c.mastered), createdAt, updatedAt: validIso(c.updatedAt || c.lastReviewedAt, createdAt), source: String(c.source || fallbackSource)
  };
  return withReviewHistorySources(norm, reviewHistorySources(norm));
}

function normalizeTombstone(c, fallbackMonthYear = null) {
  const id = String(c?.id || '').trim();
  if (!id) return null;
  const deletedSources = normalizeReviewHistorySources(c.deletedSources);
  return { id, senseId: String(c.senseId || ''), monthYear: c.monthYear || fallbackMonthYear || monthYearOf(c.deletedAt), deletedAt: validIso(c.deletedAt), ...(c.mergedInto ? { mergedInto: String(c.mergedInto).slice(0, 500), sourceFingerprint: String(c.sourceFingerprint || ''), courseId: c.courseId || 'english' } : {}), ...(deletedSources.length > 1 ? { deletedSources, courseId: c.courseId || 'english' } : {}) };
}

export class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(k) { return this.values.has(k) ? this.values.get(k) : null; }
  setItem(k, v) { this.values.set(k, String(v)); }
  removeItem(k) { this.values.delete(k); }
}

export class DriveSyncService {
  constructor(storage = globalThis.localStorage || new MemoryStorage(), fetchImpl = globalThis.fetch?.bind(globalThis)) {
    Object.assign(this, { storage, fetchImpl, accessToken: null, tokenExpiresAt: 0, googleAuthGeneration: 0, tokenRefreshPromise: null, proactiveRefreshTimer: null, syncPromise: null, credentialCleanupPayloads: new Map(), suppressEvents: false, isFreshInstall: !storage.getItem(KEYS.words), reviewHistory: new ReviewHistoryStore(storage), imageHistory: new ImageLearningHistoryStore(storage) });
    this.resetDriveCache();
    this.deviceId = this.getOrCreateDeviceId(); this.initStorage(); this.restoreGoogleToken();
  }
  appendReviewEvent(e) { return this.reviewHistory.append(e); }
  getReviewEvents() { return this.reviewHistory.all(); }
  async archiveLegacyImageLearning(data = this.getSettings().imageLearning) {
    const sig = JSON.stringify(data || {}); if (sig === this.imageMigrationSignature) return;
    await this.imageHistory.merge((data?.records || []).map(r => ({ ...r, id: `legacy:${r.id}:${r.updatedAt}`, key: r.id, decisionId: `legacy:${r.id}`, encoder: r.model?.replace(/:pairwise-v1$/, '') || LEGACY_CLIP_TAG, deviceId: this.deviceId })), data?.resetAt || '');
    this.imageMigrationSignature = sig;
  }
  async getImageEvents() { await this.archiveLegacyImageLearning(); return this.imageHistory.all(); }
  async appendImageEvent(e) { const r = await this.imageHistory.append({ ...e, deviceId: this.deviceId }); this.emitChange('image-preferences'); return r; }
  getOrCreateDeviceId() {
    const saved = String(this.storage.getItem(KEYS.deviceId) || '').trim();
    if (saved) return saved;
    const id = globalThis.crypto?.randomUUID?.() || `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.storage.setItem(KEYS.deviceId, id); return id;
  }
  read(k, fb) { return safeJson(this.storage.getItem(k), fb); }
  write(k, v) { this.storage.setItem(k, JSON.stringify(v)); }
  get pendingRevision() { return this.storage.getItem(KEYS.dirty); }
  markPending(kind) {
    // A later save (including the Quick Add window) must survive an older sync.
    const revision = (kind === 'added' || this.pendingRevision?.startsWith('add:') ? 'add:' : 'edit:') +
      (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
    this.storage.setItem(KEYS.dirty, revision);
    return revision;
  }
  emitChange(kind = 'library') {
    if (!this.suppressEvents) dispatchEvt('keepvocab:data-changed', { kind, revision: this.markPending(kind) });
  }

  initStorage() {
    if (!this.storage.getItem(KEYS.words)) this.saveWords([], { silent: true });
    if (!this.storage.getItem(KEYS.tombstones)) this.write(KEYS.tombstones, []);
    const seed = this.storage.getItem(KEYS.settings) ? this.read(KEYS.settings, {}) : { activeNotebook: getCurrentMonthNotebookTitle(), updatedAt: new Date().toISOString() };
    if (typeof seed.soundEnabled !== 'boolean') seed.soundEnabled = true;
    this.write(KEYS.settings, migrateCourseSettings(seed));
    const migrated = [], removed = [], nowIso = new Date().toISOString();
    for (const w of this.getAllWords()) {
      const norm = normalizeStoredWord(w, w?.monthYear, w?.source || 'local');
      if (norm) migrated.push(norm); else if (w?.id) { const t = normalizeTombstone({ ...w, deletedAt: nowIso }); if (t) removed.push(t); }
    }
    if (removed.length) this.saveTombstones([...this.getTombstones(), ...removed], { silent: true });
    this.saveWords(migrated, { silent: true });
    if (!this.storage.getItem(KEYS.auth)) this.write(KEYS.auth, { isConnected: false, remembered: false, email: null, lastSynced: null, lastError: null, folderId: null });
    else {
      const a = this.read(KEYS.auth, {});
      let next = !a.remembered && a.isConnected && a.email && a.lastSynced ? { ...a, remembered: true } : a;
      if (next.remembered && /session expired|renewing access is required|reconnect drive once to renew/i.test(String(next.lastError || ''))) next = { ...next, lastError: null };
      if (next !== a) this.write(KEYS.auth, next);
    }
    this.refreshNotebooks();
  }

  getGoogleClientId() { return GOOGLE_WEB_CLIENT_ID; }
  getDriveStatus() {
    const m = this.read(KEYS.auth, { isConnected: false }), isConnected = Boolean(m.isConnected && this.accessToken && Date.now() < this.tokenExpiresAt), remembered = Boolean(m.remembered);
    if (m.backupFile) return { ...m, isConnected: true, remembered: true, pending: Boolean(this.pendingRevision), autoBackupActive: !m.lastError, folderName: m.backupFile };
    return { ...m, pending: Boolean(this.pendingRevision), remembered, isConnected, autoBackupActive: Boolean(isConnected || (remembered && !m.lastError)), folderName: BACKUP_FOLDER };
  }
  restoreGoogleToken() {
    const t = this.read(KEYS.token, null), tok = String(t?.accessToken || ''), exp = Number(t?.expiresAt || 0);
    if (!tok || !Number.isFinite(exp) || exp <= Date.now() + TOKEN_BUFFER_MS) { this.clearGoogleToken(); return false; }
    this.accessToken = tok; this.tokenExpiresAt = exp; this.scheduleProactiveTokenRefresh(); return true;
  }
  persistGoogleToken() { this.write(KEYS.token, { accessToken: this.accessToken, expiresAt: this.tokenExpiresAt }); }
  clearProactiveTokenRefresh() { if (this.proactiveRefreshTimer) { globalThis.clearTimeout?.(this.proactiveRefreshTimer); this.proactiveRefreshTimer = null; } }
  scheduleProactiveTokenRefresh() {
    this.clearProactiveTokenRefresh();
    if (typeof globalThis.window === 'undefined' || typeof globalThis.setTimeout !== 'function' || !this.tokenExpiresAt || !this.getDriveStatus().remembered) return;
    const timer = globalThis.setTimeout(() => { this.proactiveRefreshTimer = null; if (this.getDriveStatus().remembered && !this.getDriveStatus().backupFile && globalThis.navigator?.onLine !== false) this.renewGoogleToken({ interactive: false }).catch(() => {}); }, Math.min(86_400_000, Math.max(30_000, this.tokenExpiresAt - Date.now() - REFRESH_LEAD_MS)));
    timer?.unref?.(); this.proactiveRefreshTimer = timer;
  }
  clearGoogleToken() { this.clearProactiveTokenRefresh(); this.accessToken = null; this.tokenExpiresAt = 0; this.storage.removeItem(KEYS.token); }
  setDriveStatus(patch) {
    const p = this.read(KEYS.auth, {}), clean = { isConnected: Boolean(patch.isConnected), remembered: patch.remembered ?? p.remembered ?? false, email: patch.email ?? p.email ?? null, lastSynced: patch.lastSynced ?? p.lastSynced ?? null, lastError: patch.lastError ?? null, folderId: patch.folderId ?? p.folderId ?? null };
    if (p.backupFile) clean.backupFile = p.backupFile;
    this.write(KEYS.auth, clean); return clean;
  }
  async waitForGoogleOAuthClient(timeoutMs = GIS_TIMEOUT_MS) {
    if (globalThis.google?.accounts?.oauth2) return true;
    if (!globalThis.document?.querySelector?.('script[src*="accounts.google.com/gsi/client"]')) return false;
    for (const end = Date.now() + timeoutMs; Date.now() < end;) { await new Promise(r => globalThis.setTimeout(r, 120)); if (globalThis.google?.accounts?.oauth2) return true; }
    return Boolean(globalThis.google?.accounts?.oauth2);
  }
  assertGoogleAuthGeneration(gen) { if (gen !== this.googleAuthGeneration) throw Object.assign(new Error('Google Drive authorization was cancelled.'), { code: 'DRIVE_AUTH_CANCELLED' }); }

  async requestGoogleToken(clientId, prompt = '', hint = '') {
    if (prompt.includes('consent') && globalThis.keepVocabDesktop?.prepareDriveConsent) await globalThis.keepVocabDesktop.prepareDriveConsent();
    return new Promise((resolve, reject) => {
      const h = String(hint || '').trim(), opt = h ? { login_hint: h } : {};
      globalThis.google.accounts.oauth2.initTokenClient({
        client_id: clientId, scope: DRIVE_SCOPE, ...opt,
        callback: res => {
          if (res?.error) {
            const messages = {
              access_denied: 'Drive access was declined. Choose an eligible Google account and allow KeepVocab to save its files.',
              org_internal: 'Google limits this app to the owner’s organization. The project owner must enable external access.',
              admin_policy_enforced: 'Your Google Workspace administrator blocks Drive access. Try a personal account or contact your administrator.'
            };
            reject(Object.assign(new Error(messages[res.error] || res.error_description || res.error), { code: String(res.error) }));
          } else if (!res?.access_token) reject(new Error('Google did not return an access token.')); else resolve(res);
        },
        error_callback: err => reject(Object.assign(new Error(err?.message || err?.type || 'Google authorization was cancelled.'), { code: String(err?.type || err?.code || '') }))
      }).requestAccessToken({ prompt, ...opt });
    });
  }
  acceptGoogleToken(res) { this.accessToken = res.access_token; this.tokenExpiresAt = Date.now() + Math.max(0, Number(res.expires_in || 3600) - 60) * 1000; this.persistGoogleToken(); this.scheduleProactiveTokenRefresh(); }

  async acquireToken({ interactive, gen, gisError }) {
    const nativeAuth = getNativeDriveAuth(), clientId = this.getGoogleClientId();
    if (!nativeAuth && !clientId) throw new Error('Connect Google Drive once on this device to enable automatic renewal.');
    if (!nativeAuth && !globalThis.google?.accounts?.oauth2 && !(await this.waitForGoogleOAuthClient())) throw gisError();
    const previous = this.getDriveStatus();
    const email = !interactive && previous.remembered ? previous.email : '';
    const res = nativeAuth
      ? await nativeAuth.authorize({ interactive, ...(email ? { email } : {}) }).then(r => ({ access_token: r.accessToken, expires_in: r.expiresIn, email: r.email }))
      : await this.requestGoogleToken(clientId, interactive ? 'select_account consent' : 'none', email);
    this.assertGoogleAuthGeneration(gen);
    if (!res.access_token || (res.scope && !res.scope.split(/\s+/).includes(DRIVE_SCOPE))) {
      throw Object.assign(new Error('Allow KeepVocab to save its files to Google Drive.'), { code: 'SCOPE_MISSING' });
    }
    // Identify the selected account with the existing drive.file grant.
    if (!res.email && (interactive || !nativeAuth || email)) {
      const about = await this.fetchImpl(`${DRIVE_API}/about?fields=user(emailAddress)`, {
        headers: { Authorization: `Bearer ${res.access_token}` }, signal: AbortSignal.timeout(20_000)
      });
      if (!about.ok) throw Object.assign(new Error('Could not confirm the Google Drive account.'), { status: about.status });
      res.email = (await about.json()).user?.emailAddress;
    }
    if (email && email.toLowerCase() !== res.email?.toLowerCase()) {
      throw Object.assign(new Error('Reconnect Drive to confirm your Google account.'), { code: 'RECONNECT_REQUIRED' });
    }
    this.assertGoogleAuthGeneration(gen);
    if (interactive) {
      this.resetDriveCache();
      this.write(KEYS.auth, { isConnected: true, remembered: true, email: res.email || null });
    } else if (res.email) this.setDriveStatus({ isConnected: true, remembered: true, email: res.email, lastError: null });
    this.acceptGoogleToken(res); return res;
  }
  async connectBackupFile(action) {
    const operate = backupFileBridge();
    if (!operate || !['create', 'open'].includes(action)) throw new Error('File selection is unavailable.');
    if (this.getDriveStatus().remembered) throw new Error('Disconnect the current backup first.');
    const gen = ++this.googleAuthGeneration;
    const selected = await operate({ action, text: emptyBackup });
    if (selected?.cancelled) return null;
    this.assertGoogleAuthGeneration(gen);
    this.clearGoogleToken();
    this.resetDriveCache();
    this.write(KEYS.auth, { isConnected: true, remembered: true, backupFile: selected.name || 'KeepVocab.json' });
    this.markPending('added');
    try { return await this.syncGoogleDrive(); }
    catch (error) {
      this.assertGoogleAuthGeneration(gen);
      if (error.code === 'INVALID_BACKUP') this.disconnectGoogleDrive(false);
      else this.setDriveStatus({ isConnected: true, lastError: error.message });
      throw error;
    }
  }

  async connectGoogleDrive() {
    if (this.getDriveStatus().backupFile) throw new Error('Disconnect the backup file before signing in.');
    const gen = ++this.googleAuthGeneration; this.tokenRefreshPromise = null;
    const p = this.acquireToken({ interactive: true, gen, gisError: () => new Error('Google Identity Services did not load. Check your connection and try again.') });
    this.tokenRefreshPromise = p; try { await p; } finally { if (this.tokenRefreshPromise === p) this.tokenRefreshPromise = null; }
    return this.finishGoogleConnection(gen);
  }
  async renewGoogleToken({ interactive = false } = {}) {
    if (this.tokenRefreshPromise) return this.tokenRefreshPromise;
    const gen = this.googleAuthGeneration;
    const p = this.acquireToken({ interactive, gen, gisError: () => Object.assign(new Error('Google Identity Services did not load.'), { code: 'TRANSIENT_GIS_UNAVAILABLE' }) }).then(res => { this.setDriveStatus({ isConnected: true, remembered: true, ...(res.email ? { email: res.email } : {}), lastError: null }); return res; });
    this.tokenRefreshPromise = p; try { return await p; } finally { if (this.tokenRefreshPromise === p) this.tokenRefreshPromise = null; }
  }

  isInteractiveAuthError(e) { return /RECONNECT|CONSENT|INTERACTION|LOGIN_REQUIRED|INVALID_GRANT|ACCESS_DENIED|SCOPE_MISSING|TOKEN_MISSING/.test(`${String(e?.code || e?.type || '').toUpperCase()} ${String(e?.message || '').toUpperCase()}`); }
  isTransientNetworkError(e) {
    if (globalThis.navigator?.onLine === false) return true;
    const code = String(e?.code || e?.type || '').toUpperCase(), msg = String(e?.message || '').toLowerCase();
    return code === 'TRANSIENT_GIS_UNAVAILABLE' || e?.name === 'TypeError' || e?.name === 'AbortError' || e?.name === 'TimeoutError' || Number(e?.status) >= 500 || Number(e?.status) === 429 || /failed to fetch|network|offline|timed out|timeout|did not load|load failed|internet/.test(msg);
  }
  renewalFailureMessage(e) { return this.isInteractiveAuthError(e) ? 'Google Drive needs one confirmation. Tap Reconnect Drive once.' : globalThis.navigator?.onLine === false ? 'Drive will reconnect automatically when this device is online.' : 'Drive could not renew in the background. Tap Reconnect Drive once if it does not recover automatically.'; }
  handleAuthFailure(err, gen, { keepTokenIfLive = false, clearOnPermanent = false, wrapRenewal = false } = {}) {
    this.assertGoogleAuthGeneration(gen);
    const transient = this.isTransientNetworkError(err) && !this.isInteractiveAuthError(err), msg = keepTokenIfLive ? err.message : this.renewalFailureMessage(err);
    if (clearOnPermanent && !transient) this.clearGoogleToken();
    this.setDriveStatus({ isConnected: keepTokenIfLive && Boolean(this.accessToken && Date.now() < this.tokenExpiresAt), remembered: true, lastError: transient ? null : msg });
    throw (wrapRenewal ? new Error(msg, { cause: err }) : err);
  }
  async finishGoogleConnection(gen = this.googleAuthGeneration) {
    try { this.assertGoogleAuthGeneration(gen); this.setDriveStatus({ isConnected: true, remembered: true, lastError: null }); const sync = await this.syncGoogleDrive(); this.assertGoogleAuthGeneration(gen); return { ...sync }; }
    catch (err) { this.handleAuthFailure(err, gen, { keepTokenIfLive: true }); }
  }
  async resumeGoogleDrive() {
    const gen = this.googleAuthGeneration; if (!this.getDriveStatus().remembered) return null;
    if (this.getDriveStatus().backupFile) return this.syncGoogleDrive();
    try { await this.renewGoogleToken({ interactive: false }); this.assertGoogleAuthGeneration(gen); return await this.finishGoogleConnection(gen); }
    catch (err) { this.handleAuthFailure(err, gen, { clearOnPermanent: true }); }
  }
  disconnectGoogleDrive(revoke = true) {
    this.googleAuthGeneration += 1; this.tokenRefreshPromise = null; this.clearProactiveTokenRefresh();
    const nativeAuth = getNativeDriveAuth();
    if (this.getDriveStatus().backupFile) backupFileBridge()?.({ action: 'disconnect' }).catch(() => {});
    else if (revoke && nativeAuth) nativeAuth.revoke().catch(() => {});
    else if (revoke && this.accessToken && globalThis.google?.accounts?.oauth2?.revoke) globalThis.google.accounts.oauth2.revoke(this.accessToken, () => {});
    this.clearGoogleToken(); this.resetDriveCache();
    this.storage.removeItem(KEYS.auth);
    return this.setDriveStatus({ isConnected: false, remembered: false, lastError: null });
  }
  async renewForRequest(gen) { try { await this.renewGoogleToken({ interactive: false }); this.assertGoogleAuthGeneration(gen); } catch (err) { this.handleAuthFailure(err, gen, { wrapRenewal: true }); } }

  async authorizedFetch(url, options = {}, retried = false) {
    const gen = this.googleAuthGeneration;
    if (!this.fetchImpl) throw new Error('This browser does not support network requests.');
    if (!this.accessToken || Date.now() >= this.tokenExpiresAt) { this.clearGoogleToken(); if (!this.getDriveStatus().remembered) throw new Error('Connect Google Drive to start syncing.'); await this.renewForRequest(gen); }
    const token = this.accessToken;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(45_000), ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
    this.assertGoogleAuthGeneration(gen);
    if (!res.ok) {
      let detail = ''; try { detail = (await res.json())?.error?.message || ''; } catch { /* non-JSON */ }
      this.assertGoogleAuthGeneration(gen);
      if (res.status === 401 && !retried && this.getDriveStatus().remembered) {
        if (this.accessToken === token) {
          this.clearGoogleToken();
          const native = getNativeDriveAuth();
          if (native?.clearToken) await native.clearToken({ token });
          this.assertGoogleAuthGeneration(gen);
        }
        if (!this.accessToken) await this.renewForRequest(gen);
        return this.authorizedFetch(url, options, true);
      }
      if (res.status === 401) { this.clearGoogleToken(); const msg = 'Google Drive needs one confirmation. Tap Reconnect Drive once.'; this.setDriveStatus({ isConnected: false, remembered: true, lastError: msg }); throw new Error(msg); }
      if (res.status === 403) throw new Error(`Google Drive access was denied.${detail ? ` ${detail}` : ''}`);
      throw Object.assign(new Error(`Google Drive request failed (${res.status}).${detail ? ` ${detail}` : ''}`), { status: res.status });
    }
    return res;
  }

  async listFiles(q) {
    const params = new URLSearchParams({ q, spaces: 'drive', pageSize: '1000', fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,version,appProperties,parents)' }), files = [];
    for (let pageToken; ;) {
      if (pageToken) params.set('pageToken', pageToken);
      const p = await (await this.authorizedFetch(`${DRIVE_API}/files?${params}`)).json();
      if (Array.isArray(p.files)) files.push(...p.files);
      if (!(pageToken = p.nextPageToken)) return files;
    }
  }
  async createMetadata(m) { return (await this.authorizedFetch(`${DRIVE_API}/files?fields=id,name,mimeType,modifiedTime,version,appProperties,parents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(m) })).json(); }
  async findOrCreateBackupFolder() {
    const folders = await this.listFiles(`trashed=false and mimeType='application/vnd.google-apps.folder' and appProperties has { key='${BACKUP_PROP}' and value='folder' }`);
    return folders.find(f => f.name === BACKUP_FOLDER) || folders[0] || this.createMetadata({ name: BACKUP_FOLDER, mimeType: 'application/vnd.google-apps.folder', appProperties: { [BACKUP_PROP]: 'folder', schemaVersion: String(SCHEMA_VERSION) } });
  }
  listBackupFiles(folderId) { return this.listFiles(`'${folderId}' in parents and trashed=false and appProperties has { key='${BACKUP_PROP}' and value='data' }`); }
  resetDriveCache() {
    this.checkpoint = null;
    this.fileSnapshot = null;
    this.remoteVersions = new Map();
    this.driveCache = new Map();
    this.driveEtags = new Map();
    this.cacheSize = 0;
  }
  cacheFile(file, payload, etag) {
    if (!file?.version || !file.id) return;
    const size = JSON.stringify(payload).length;
    const remove = id => {
      this.cacheSize -= this.driveCache.get(id).size;
      this.driveCache.delete(id);
    };
    if (this.driveCache.has(file.id)) remove(file.id);
    if (size > 4_000_000) return;
    while (this.cacheSize + size > 4_000_000) remove(this.driveCache.keys().next().value);
    this.driveCache.set(file.id, { version: file.version, payload, etag, size });
    this.cacheSize += size;
  }
  async readBackupFiles(files, gen) {
    const payloads = new Map();
    // Bound memory and network pressure on mobile. Drain requests before retrying a failed batch.
    for (let i = 0; i < files.length; i += 4) {
      this.assertGoogleAuthGeneration(gen);
      const results = await Promise.allSettled(files.slice(i, i + 4).map(async file => {
        const cached = this.driveCache.get(file.id);
        if (cached && cached.version === file.version) {
          payloads.set(file.id, cached.payload);
          this.driveEtags.set(file.id, cached.etag);
          return;
        }
        if (cached) {
          this.cacheSize -= cached.size;
          this.driveCache.delete(file.id);
        }
        const payload = await this.downloadJsonFile(file.id, { cleanupCredentials: file.appProperties.kind === 'settings', gen });
        payloads.set(file.id, payload);
        if (!this.credentialCleanupPayloads.has(file.id)) this.cacheFile(file, payload, this.driveEtags.get(file.id));
      }));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    }
    this.assertGoogleAuthGeneration(gen);
    return payloads;
  }
  async downloadJsonFile(fileId, { cleanupCredentials = false, gen = this.googleAuthGeneration } = {}) {
    const res = await this.authorizedFetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`), payload = await res.json(), clean = withoutDriveCredentials(payload);
    this.assertGoogleAuthGeneration(gen);
    this.driveEtags.set(fileId, res.headers?.get('ETag') || null);
    if (cleanupCredentials && JSON.stringify(clean) !== JSON.stringify(payload)) this.credentialCleanupPayloads.set(fileId, { payload: clean, etag: res.headers?.get('ETag') || null });
    return clean;
  }
  async createJsonFile(folderId, name, kind, payload, monthYear = '', properties = {}) {
    const b = `keepvocab_${Date.now()}_${Math.random().toString(36).slice(2)}`, meta = { name, mimeType: 'application/json', parents: [folderId], appProperties: { [BACKUP_PROP]: 'data', kind, schemaVersion: String(SCHEMA_VERSION), ...(monthYear ? { monthYear } : {}), ...properties } };
    const clean = withoutDriveCredentials(payload);
    const body = [`--${b}`, 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(meta), `--${b}`, 'Content-Type: application/json', '', JSON.stringify(clean), `--${b}--`, ''].join('\r\n');
    const gen = this.googleAuthGeneration;
    const response = await this.authorizedFetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,name,mimeType,modifiedTime,version,appProperties,parents`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body });
    const created = await response.json();
    this.assertGoogleAuthGeneration(gen);
    this.remoteVersions.set(created.id, created.version);
    this.cacheFile(created, clean, response.headers?.get('ETag'));
    return created;
  }
  async updateJsonFile(fileId, payload, { ifMatch } = {}) {
    const gen = this.googleAuthGeneration, tag = this.driveEtags.get(fileId);
    if (!ifMatch && tag && !/^W\//i.test(tag)) ifMatch = tag;
    const clean = withoutDriveCredentials(payload);
    const res = await this.authorizedFetch(`${DRIVE_UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime,version`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...(ifMatch ? { 'If-Match': ifMatch } : {}) }, body: JSON.stringify(clean) });
    this.credentialCleanupPayloads.delete(fileId);
    const updated = await res.json();
    this.assertGoogleAuthGeneration(gen);
    this.remoteVersions.set(fileId, updated.version);
    this.cacheFile(updated, clean, res.headers?.get('ETag'));
    return updated;
  }
  async updateSettingsBackup(fileId, payload) {
    const c = this.credentialCleanupPayloads.get(fileId);
    if (c && (!c.etag || /^W\//i.test(c.etag))) return false;
    try { await this.updateJsonFile(fileId, payload, { ifMatch: c?.etag }); return true; }
    catch (err) { if (err.status !== 412 || !c) throw err; this.credentialCleanupPayloads.delete(fileId); return false; }
  }
  async upsertDriveJson(existingId, changed, folderId, name, kind, payload, monthYear = '', props = {}, backend = this) {
    if (!existingId) { await backend.createJsonFile(folderId, name, kind, payload, monthYear, props); return 'created'; }
    if (changed) { await backend.updateJsonFile(existingId, payload); return 'updated'; }
    return '';
  }

  getNotebooks() { return this.read(KEYS.notebooks, []); }
  refreshNotebooks() {
    const names = new Set([this.getSettings().activeNotebook || getCurrentMonthNotebookTitle()]);
    for (const w of this.getWords()) names.add(w.notebook || `${w.monthYear} Vocabulary`);
    const list = [...names].filter(Boolean).map(name => ({ name, isAuto: true, monthYear: String(name).replace(/ Vocabulary$/, '') })).sort((a, b) => new Date(`${b.monthYear} 1`) - new Date(`${a.monthYear} 1`));
    this.write(KEYS.notebooks, list); return list;
  }
  getWords() { const cid = this.getActiveCourseId(); return this.getAllWords().filter(w => (w.courseId || 'english') === cid); }
  getAllWords() { return arrOf(this.read(KEYS.words, [])); }
  getWordsByMonthYear(my) { return this.getWords().filter(w => w.monthYear === my || String(w.notebook || '').includes(my)); }
  getMonthlyArchives() {
    const map = new Map();
    for (const w of this.getWords()) {
      const my = w.monthYear || String(w.notebook || '').replace(/ Vocabulary$/, ''), arch = map.get(my) || map.set(my, { monthYear: my, words: [], count: 0, wordCount: 0, mastered: 0 }).get(my);
      arch.words.push(w); arch.count += 1; if (w.mastered) arch.mastered += 1;
    }
    return [...map.values()].map(a => ({ ...a, wordCount: new Set(a.words.map(w => String(w.word || '').trim().toLowerCase())).size })).sort((a, b) => new Date(`${b.monthYear} 1`) - new Date(`${a.monthYear} 1`));
  }
  saveWords(words, { silent = false } = {}) { this.write(KEYS.words, arrOf(words)); if (!silent) this.emitChange('library'); }
  getTombstones() { return arrOf(this.read(KEYS.tombstones, [])); }
  saveTombstones(t, { silent = false } = {}) { this.write(KEYS.tombstones, arrOf(t)); if (!silent) this.emitChange('library'); }
  addWord(w, nb = null) { return this.addWords([w], nb)[0]; }

  addWords(wordObjects, targetNotebook = null) {
    const notebook = targetNotebook || getCurrentMonthNotebookTitle(), monthYear = notebook.replace(/ Vocabulary$/, ''), now = new Date().toISOString();
    const cands = arrOf(wordObjects).map(w => normalizeStoredWord({ ...w, courseId: w?.courseId || this.getActiveCourseId(), createdAt: w?.createdAt || now, updatedAt: now }, monthYear, 'manual'));
    if (!cands.length || cands.some(w => !w)) throw new Error('Enter at least one valid meaning.');
    if (new Set(cands.map(senseIdentity)).size !== cands.length) throw new Error('The selected meanings contain a duplicate definition.');
    const existing = this.getAllWords(), dup = cands.find(c => existing.some(w => senseIdentity(w) === senseIdentity(c)));
    if (dup) throw new Error(`That meaning of “${dup.word}” is already in ${notebook}. Choose a different meaning or edit the definition.`);
    // Only our normalized append operation can extend a checkpoint. Edits, imports,
    // other windows and reused IDs go through the normal conflict resolution path.
    const base = this.checkpoint;
    const append = base && base.words === this.storage.getItem(KEYS.words) &&
      new Set(cands.map(w => w.id)).size === cands.length &&
      cands.every(w => !base.ids.has(w.id) && reviewHistorySources(w).every(src => src.wordId === w.id));
    this.isFreshInstall = false;
    this.saveWords([...cands, ...existing], { silent: true });
    if (append) {
      for (const w of cands) base.ids.add(w.id);
      base.words = this.storage.getItem(KEYS.words);
      base.additions.push(...JSON.parse(JSON.stringify(cands)));
    } else this.checkpoint = null;
    this.emitChange('added'); this.refreshNotebooks(); return cands;
  }

  updateWord(wordId, patch = {}) {
    const words = this.getAllWords(), idx = words.findIndex(w => w.id === wordId);
    if (idx === -1) throw new Error('That vocabulary entry no longer exists.');
    const prev = words[idx], now = new Date().toISOString();
    const clean = Object.fromEntries(WORD_STR_FIELDS.filter(k => Object.hasOwn(patch, k)).map(k => [k, String(patch[k] ?? '').trim()]));
    if (Object.hasOwn(patch, 'meaningSupport')) clean.meaningSupport = normalizeMeaningSupport(patch.meaningSupport);
    if (Object.hasOwn(patch, 'explanationVersion')) clean.explanationVersion = Number(patch.explanationVersion) || 0;
    if (Object.hasOwn(patch, 'imageScenes')) clean.imageScenes = normalizeImageScenes(patch.imageScenes);
    if (Array.isArray(patch.groupedSenses)) clean.groupedSenses = normalizeGroupedSenses(patch.groupedSenses);
    if (Array.isArray(patch.sourceDefinitions)) clean.sourceDefinitions = uniqStrings(patch.sourceDefinitions);
    if (Array.isArray(patch.labels)) clean.labels = uniqStrings(patch.labels, { max: 20 });
    if (patch.imageFeedback && typeof patch.imageFeedback === 'object') clean.imageFeedback = normalizeImageFeedback(patch.imageFeedback, now);
    if (clean.word !== undefined) { clean.word = cleanWord(clean.word).toLowerCase(); if (!clean.word) throw new Error('Word cannot be empty.'); }
    if (clean.definition !== undefined && !clean.definition) throw new Error('Definition cannot be empty.');
    if (clean.imageCustomConcept !== undefined) clean.imageCustomConcept = clean.imageCustomConcept.slice(0, 160);
    if (clean.imageUrl !== undefined) { const u = safeImageUrl(clean.imageUrl); if (clean.imageUrl && !u) throw new Error('Image URL must start with https:// or be a PNG, JPEG, WebP, or GIF data image.'); clean.imageUrl = u; }
    if (clean.imageSourceUrl !== undefined) { const u = safeImageSourceUrl(clean.imageSourceUrl); if (clean.imageSourceUrl && !u) throw new Error('Image source URL must start with https:// and contain no credentials.'); clean.imageSourceUrl = u; }
    const translationLanguage = inferTranslationLang(clean.translation ?? prev.translation, clean.translationLanguage, clean.translation === undefined ? (prev.translationLanguage || 'en') : null);
    if (clean.definition !== undefined && clean.definition !== prev.definition && clean.sourceDefinition === undefined) Object.assign(clean, { sourceDefinition: clean.definition, sourceFingerprint: '', explanationSource: 'manual' });
    const updated = { ...prev, ...clean, translationLanguage, updatedAt: now };
    if (sourceDefinitionFingerprint(updated) !== sourceDefinitionFingerprint(prev)) { delete updated.reviewHistoryIdentity; delete updated.reviewHistoryAliases; }
    delete updated.conciseDefinition; delete updated.conciseDefinitionSource;
    if (semanticIdentity(updated) !== semanticIdentity(prev)) {
      delete updated.imageScenes; delete updated.imageFeedback; delete updated.imageRejectedUrls;
      if (clean.imageUrl === undefined) for (const k of ['imageUrl', 'imageSourceUrl', 'imageAttribution', 'imageLicense', 'imageSearchQuery']) updated[k] = '';
    }
    if (words.some((w, i) => i !== idx && senseIdentity(w) === senseIdentity(updated))) throw new Error(`That meaning of “${updated.word}” is already in ${updated.notebook}.`);
    words[idx] = updated; this.saveWords(words); return updated;
  }

  mergeWordMeanings(wordIds) {
    const ids = new Set(arrOf(wordIds).map(String)), words = this.getAllWords(), records = words.filter(w => ids.has(String(w.id)));
    if (ids.size < 2 || records.length !== ids.size) throw new Error('The duplicate meanings changed. Review them again before merging.');
    const first = records[0];
    if (!records.every(w => ['word', 'partOfSpeech', 'monthYear', 'courseId'].every(k => (w[k] || '') === (first[k] || ''))) || !records.every((l, i) => records.slice(i + 1).every(r => areSensesNearDuplicate(l, r)))) throw new Error('Only near-identical meanings of the same word in this month can be merged.');
    const stats = records.map(normalizeWordPracticeStats), latest = [...records].sort((a, b) => learnTs(b) - learnTs(a))[0];
    const target = [...records].sort((a, b) => normalizeWordPracticeStats(b).attempts - normalizeWordPracticeStats(a).attempts || String(a.id).localeCompare(String(b.id)))[0];
    let merged = { ...target };
    for (const f of ['srs', 'mastery', 'lastExerciseResult', 'lastReviewedAt']) if (latest[f] !== undefined) merged[f] = latest[f];
    const sum = (list, k) => list.reduce((t, i) => t + Number(i[k] || 0), 0), maxIso = (list, k) => isoOrEmpty(newestTs(...list.map(i => i[k])));
    const byMode = Object.fromEntries([...new Set(stats.flatMap(i => Object.keys(i.byMode)))].map(m => {
      const items = stats.map(i => i.byMode[m]).filter(Boolean);
      return [m, { ...Object.fromEntries(['selections', 'attempts', 'recalled', 'missed'].map(k => [k, sum(items, k)])), lastSelectedAt: maxIso(items, 'lastSelectedAt'), lastAnsweredAt: maxIso(items, 'lastAnsweredAt') }];
    }));
    merged.practiceStats = {
      ...normalizeWordPracticeStats(latest), ...Object.fromEntries(['attempts', 'recalled', 'missed', 'selections', 'recallAttempts', 'unaidedRecalled', 'recognitionCorrect', 'assistedCorrect', 'hintsUsed', 'timedRecallCount', 'recallTimeTotalMs'].map(k => [k, sum(stats, k)])),
      successfulRecallDays: Math.max(...stats.map(i => i.successfulRecallDays)), legacySuccessfulReviews: Math.max(...stats.map(i => i.legacySuccessfulReviews)),
      lastUnaidedRecallAt: maxIso(stats, 'lastUnaidedRecallAt'), lastCorrectAt: maxIso(stats, 'lastCorrectAt'), lastMissedAt: maxIso(stats, 'lastMissedAt'), lastSelectedAt: maxIso(stats, 'lastSelectedAt'),
      recentResults: stats.flatMap(i => i.recentResults).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt)).slice(-20), byMode
    };
    const mistakes = records.map(w => w.mistakes || {}), sumMap = k => { const r = {}; for (const m of mistakes) for (const [n, c] of Object.entries(m[k] || {})) r[n] = (r[n] || 0) + Math.max(0, Number(c) || 0); return r; };
    merged.mistakes = { version: 1, incorrectAttempts: mistakes.reduce((t, m) => t + Math.max(0, Number(m.incorrectAttempts) || 0), 0), consecutiveFailures: Math.max(0, Number(latest.mistakes?.consecutiveFailures) || 0), lastMistakeAt: maxIso(mistakes, 'lastMistakeAt'), recentFailures: mistakes.flatMap(m => arrOf(m.recentFailures)).filter(v => Number.isFinite(Date.parse(v))).sort((a, b) => Date.parse(a) - Date.parse(b)).slice(-20), byExercise: sumMap('byExercise'), confusions: sumMap('confusions') };
    merged.productiveSamples = [...new Map(records.flatMap(w => arrOf(w.productiveSamples)).map(s => [JSON.stringify([s.createdAt, s.exerciseType, s.text, s.correct]), s])).values()].sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)).slice(-20);
    for (const k of ['lastRecalledAt', 'lastPracticedAt']) { const at = maxIso(records, k); if (at) merged[k] = at; }
    const dates = records.map(w => Date.parse(w.nextReviewDate || w.createdAt)).filter(Number.isFinite);
    Object.assign(merged, { box: Math.min(...records.map(w => Number(w.box) || 1)), mastered: records.every(w => w.mastered), nextReviewDate: new Date(dates.length ? Math.min(...dates) : Date.now()).toISOString(), sourceDefinitions: [...new Set(records.flatMap(w => [w.sourceDefinition || w.definition, ...arrOf(w.sourceDefinitions)]))], groupedSenses: normalizeGroupedSenses(records.flatMap(originalSenses)), updatedAt: new Date().toISOString() });
    merged = withReviewHistorySources(merged, records.flatMap(reviewHistorySources));
    const removed = records.filter(w => w.id !== merged.id);
    this.saveTombstones([...this.getTombstones().filter(t => !removed.some(w => w.id === t.id)), ...removed.map(w => makeTombstone(w, merged.updatedAt, { courseId: w.courseId || 'english', sourceFingerprint: sourceDefinitionFingerprint(w), mergedInto: merged.id }))], { silent: true });
    this.saveWords(words.flatMap(w => (!ids.has(String(w.id)) ? [w] : w.id === merged.id ? [merged] : [])));
    this.refreshNotebooks(); return merged;
  }

  unmergeWordMeanings(wordId) {
    const words = this.getAllWords(), idx = words.findIndex(w => w.id === wordId);
    if (idx === -1) throw new Error('That vocabulary entry no longer exists.');
    const target = words[idx], unique = [], seen = new Set(), senseKey = (pos, def) => `${cleanPos(pos, target.partOfSpeech)}|${cleanSense(def)}`;
    for (const item of arrOf(target.groupedSenses)) { const def = String(item?.sourceDefinition || item?.definition || '').trim(); if (def) { const k = senseKey(item?.partOfSpeech, def); if (!seen.has(k)) { seen.add(k); unique.push(item); } } }
    if (unique.length < 2) throw new Error('Only merged meanings can be unmerged.');
    const now = new Date().toISOString(), primaryIdx = Math.max(0, unique.findIndex(i => senseKey(i?.partOfSpeech, i?.sourceDefinition || i?.definition) === senseKey(target.partOfSpeech, target.sourceDefinition || target.definition)));
    const buildSense = (item, isPrimary) => {
      const pos = cleanPos(item.partOfSpeech, target.partOfSpeech), def = String(item.definition || item.sourceDefinition || (isPrimary ? target.definition : '')).trim(), src = String(item.sourceDefinition || def).trim();
      const base = isPrimary ? { ...target, ...item, id: target.id, reviewHistorySources: [], senseId: makeSenseId(target.word, pos, src) }
        : { ...item, id: undefined, word: target.word, lemma: target.lemma, phonetic: target.phonetic, audioUrl: target.audioUrl, courseId: target.courseId || 'english', languageCode: target.languageCode || 'en', usageNote: item.usageNote || '', example: item.example || '', exampleSourceUrl: item.exampleSourceUrl || '', exampleAttribution: item.exampleAttribution || '', exampleLicense: item.exampleLicense || '', translation: item.translation || '', translationLanguage: item.translationLanguage || target.translationLanguage, labels: arrOf(item.labels), antonyms: arrOf(item.antonyms), monthYear: target.monthYear, notebook: target.notebook, createdAt: now };
      const built = normalizeStoredWord({ ...base, partOfSpeech: pos, definition: def, sourceDefinition: src, sourceDefinitions: [src], groupedSenses: [], updatedAt: now }, target.monthYear, target.source || 'manual');
      if (built) built.sourceFingerprint = sourceDefinitionFingerprint(built);
      return built;
    };
    const primary = buildSense(unique[primaryIdx], true), existingIds = new Set([...words.filter(w => w.id !== target.id).map(senseIdentity), senseIdentity(primary)]), extras = [];
    unique.forEach((item, i) => { if (i === primaryIdx) return; const c = buildSense(item, false); if (c && !existingIds.has(senseIdentity(c))) { existingIds.add(senseIdentity(c)); extras.push(c); } });
    if (!extras.length) throw new Error('Those unmerged meanings already exist in this notebook.');
    this.saveWords([...words.slice(0, idx), primary, ...extras, ...words.slice(idx + 1)]); this.refreshNotebooks(); return [primary, ...extras];
  }

  deleteWord(wordId) {
    const words = this.getAllWords(), del = words.find(w => w.id === wordId);
    if (!del) return false;
    const sources = reviewHistorySources(del), tombs = [...this.getTombstones().filter(t => t.id !== del.id), makeTombstone(del, new Date().toISOString(), sources.length > 1 ? { deletedSources: sources, courseId: del.courseId || 'english' } : {})];
    this.suppressEvents = true; this.saveWords(words.filter(w => w.id !== wordId), { silent: true }); this.saveTombstones(tombs, { silent: true }); this.refreshNotebooks();
    this.suppressEvents = false; this.emitChange('library'); return true;
  }

  getSettings() {
    const s = migrateCourseSettings(this.read(KEYS.settings, {}));
    for (const p of Object.values(s.courseProfiles)) { p.exerciseActivityByDevice = activityByDevice(p); p.reviewActivity = aggregateActivity(p.exerciseActivityByDevice); Object.assign(p, currentStudyStats(p)); }
    return migrateCourseSettings(s);
  }
  updateSettings(patch, { silent = false } = {}) {
    const previous = this.getSettings();
    if (patch.dailyGoal) {
      const legacy = Object.fromEntries(Object.keys(previous.reviewActivity)
        .filter(key => !previous.streakTargets?.[key])
        .map(key => [key, previous.dailyGoal]));
      const earned = previous.reviewsToday
        ? targetsForToday({ ...previous, dailyGoal: Math.min(previous.dailyGoal, patch.dailyGoal) })
        : previous.streakTargets;
      patch = { ...patch, streakTargets: mergeStreakTargets(legacy, earned, patch.streakTargets) };
    }
    const s = updateActiveCourseSettings(previous, { ...patch, updatedAt: new Date().toISOString() });
    this.write(KEYS.settings, s); this.isFreshInstall = false; if (!silent) this.emitChange('settings'); return s;
  }
  getActiveCourseId() { return this.getSettings().activeCourseId || 'english'; }
  updateCourseProfile(courseId, patch = {}, { silent = false } = {}) {
    const settings = this.getSettings(); if (!isCourseId(courseId)) throw new Error(`Unknown course: ${courseId}`);
    const prev = settings.courseProfiles?.[courseId] || {}, ts = new Date().toISOString(), profile = { ...prev, ...stampPracticePreferences(prev, patch, ts), courseId, updatedAt: ts };
    const next = { ...settings, courseProfiles: { ...settings.courseProfiles, [courseId]: profile }, updatedAt: ts };
    this.write(KEYS.settings, courseId === settings.activeCourseId ? migrateCourseSettings({ ...next, ...profile }) : next);
    this.isFreshInstall = false; if (!silent) this.emitChange('settings'); return profile;
  }
  setActiveCourseId(courseId) {
    if (!isCourseId(courseId)) throw new Error(`Unknown course: ${courseId}`);
    const s = migrateCourseSettings(this.getSettings()); s.updatedAt = new Date().toISOString();
    this.write(KEYS.settings, s); this.isFreshInstall = false; this.refreshNotebooks(); this.emitChange('course'); return courseId;
  }

  ensureStreakProtection(date = new Date()) {
    const s = this.getSettings(), goal = Math.max(1, Math.round(Number(s.dailyGoal) || 20));
    let awards = normalizedDateList(s.streakFreezeAwards), used = normalizedDateList(s.streakFreezeDates), seededFreeze = false;
    const targets = targetsForToday(s, date);
    const curStreak = streakFromActivity(s.reviewActivity || {}, date, used, goal, targets);
    if (curStreak >= 3 && !awards.length && !used.length) { awards = [localDateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1, 12))]; seededFreeze = true; }
    const auto = autoApplyStreakFreezes({ ...s, dailyGoal: goal, streakFreezeAwards: awards, streakFreezeDates: used }, date);
    used = auto.streakFreezeDates;
    const needsTarget = s.reviewActivity?.[localDateKey(date)] && targets !== s.streakTargets;
    if (!needsTarget && !seededFreeze && !auto.changed) return { appliedDates: [], streak: curStreak, seededFreeze: false, bankedFreezes: bankedStreakFreezes(awards, used) };
    const dailyStreak = streakFromActivity(s.reviewActivity || {}, date, used, goal, targets), longestStreak = longestStreakFromActivity(s.reviewActivity || {}, used, s.longestStreak, goal, targets);
    this.updateSettings({ streakTargets: targets, streakFreezeAwards: awards, streakFreezeDates: used, dailyStreak, longestStreak }, { silent: !auto.changed });
    if (localDateKey(date) === localDateKey()) notifyStreakProtection(dailyStreak, auto.appliedDates);
    return { appliedDates: auto.appliedDates, streak: dailyStreak, seededFreeze, bankedFreezes: bankedStreakFreezes(awards, used) };
  }

  recordReview(date = new Date()) {
    const key = localDateKey(date), s = this.getSettings(), dailyGoal = Math.max(1, Math.round(Number(s.dailyGoal) || 20)), shards = activityByDevice(s), prevAct = aggregateActivity(shards);
    let awards = normalizedDateList(s.streakFreezeAwards), used = normalizedDateList(s.streakFreezeDates);
    const auto = autoApplyStreakFreezes({ ...s, dailyGoal, reviewActivity: prevAct, streakFreezeAwards: awards, streakFreezeDates: used }, date);
    used = auto.streakFreezeDates;
    const streakTargets = targetsForToday(s, date);
    const previousStreak = streakFromActivity(prevAct, date, used, dailyGoal, streakTargets), prevToday = Number(prevAct[key] || 0);
    const dev = { ...(shards[this.deviceId] || {}) }; dev[key] = Number(dev[key] || 0) + 1; shards[this.deviceId] = normalizedActivity(dev);
    const reviewActivity = aggregateActivity(shards), reviewsToday = Number(reviewActivity[key] || 0), reachedGoal = prevToday < dailyGoal && reviewsToday >= dailyGoal;
    const streak = streakFromActivity(reviewActivity, date, used, dailyGoal, streakTargets);
    const extended = streak > previousStreak;
    let earnedFreeze = false;
    if (extended && shouldAwardStreakFreeze(streak, key, awards, used)) { awards = normalizedDateList([...awards, key]); earnedFreeze = true; }
    const longestStreak = longestStreakFromActivity(reviewActivity, used, s.longestStreak, dailyGoal, streakTargets);
    this.updateSettings({ exerciseActivityByDevice: shards, reviewActivity, streakTargets, reviewsDate: key, reviewsToday, lastReviewDate: key, dailyStreak: streak, longestStreak, streakFreezeDates: used, streakFreezeAwards: awards });
    if (key === localDateKey()) {
      if (extended) dispatchEvt('keepvocab:streak-extended', { streak, previousStreak, date: key, milestone: isStreakMilestone(streak) ? streak : null, earnedFreeze, freezeProtected: auto.appliedDates.length > 0, bankedFreezes: bankedStreakFreezes(awards, used) });
      else notifyStreakProtection(streak, auto.appliedDates);
      if (reachedGoal) dispatchEvt('keepvocab:goal-reached', { completed: reviewsToday, dailyGoal, streak, date: key });
    }
    return reviewsToday;
  }

  getActiveNotebook() { return this.getSettings().activeNotebook || getCurrentMonthNotebookTitle(); }
  setActiveNotebook(nb) { if (!this.getNotebooks().some(n => n.name === nb)) throw new Error(`Notebook “${nb}” does not exist.`); if (this.getSettings().activeNotebook !== nb) this.updateSettings({ activeNotebook: nb }); return nb; }
  exportDictionaryText(nb = null) { return this.getWords().filter(w => !nb || w.notebook === nb).map(w => `📌 [${w.word.toUpperCase()}]${w.phonetic ? ` (${w.phonetic})` : ''}\n• ${w.partOfSpeech}: ${w.definition}\n${w.example ? `• Example: ${w.example}\n` : ''}`).join('\n---\n'); }

  async syncGoogleDrive() {
    if (this.syncPromise && this.syncGeneration === this.googleAuthGeneration) return this.syncPromise;
    this.syncGeneration = this.googleAuthGeneration;
    const revision = this.pendingRevision, gen = this.googleAuthGeneration;
    const sync = this.performDriveSync().catch(error => {
      this.assertGoogleAuthGeneration(gen);
      if (error.status !== 412) throw error;
      this.resetDriveCache();
      return this.performDriveSync();
    }).then(result => {
      this.assertGoogleAuthGeneration(gen);
      if (revision && this.pendingRevision === revision) this.storage.removeItem(KEYS.dirty);
      return result;
    }).finally(() => { if (this.syncPromise === sync) this.syncPromise = null; });
    return (this.syncPromise = sync);
  }

  localSyncState() {
    return {
      words: this.storage.getItem(KEYS.words), tombs: this.storage.getItem(KEYS.tombstones),
      settings: this.storage.getItem(KEYS.settings), day: localDateKey(),
      providers: JSON.stringify([getGeminiBackupRecord(this.storage), getImageProviderBackupRecord(this.storage)]),
      reviews: this.reviewHistory.queue, images: this.imageHistory.queue
    };
  }

  driveVersion(folderId) {
    const versions = [...this.remoteVersions];
    return versions.every(([id, version]) => id && version) ? JSON.stringify([folderId, versions.sort()]) : null;
  }

  // Append only to unambiguous, already merged months. A missing or duplicate
  // month, a deleted meaning or an unknown schema needs full reconciliation.
  async syncAdditions(backend, monthlyFiles, additions, gen) {
    const byMonth = new Map();
    for (const word of additions) {
      if (!byMonth.has(word.monthYear)) byMonth.set(word.monthYear, []);
      byMonth.get(word.monthYear).push(word);
    }
    const targets = [];
    for (const month of byMonth.keys()) {
      const group = monthlyFiles.get(month);
      if (group?.length !== 1) return null;
      targets.push(group[0]);
    }
    if (!targets.length) return 0;
    const payloads = await backend.readBackupFiles(targets, gen);
    const ids = new Set(additions.map(w => w.id));
    for (const file of targets) {
      const data = payloads.get(file.id);
      if (data?.schemaVersion !== SCHEMA_VERSION || data.monthYear !== file.appProperties.monthYear ||
          !Array.isArray(data.words) || data.words.some(w => ids.has(w?.id)) ||
          !Array.isArray(data.tombstones) || data.tombstones.some(t => ids.has(t?.id))) return null;
    }
    for (const file of targets) {
      this.assertGoogleAuthGeneration(gen);
      const data = payloads.get(file.id);
      const words = sortById([...data.words, ...byMonth.get(data.monthYear)]);
      await backend.updateJsonFile(file.id, { ...data, updatedAt: new Date().toISOString(), words });
    }
    return targets.length;
  }

  async performDriveSync() {
    const gen = this.googleAuthGeneration, revision = this.pendingRevision;
    this.credentialCleanupPayloads.clear();
    this.driveEtags.clear();
    const { backupFile, folderId } = this.getDriveStatus();
    const base = this.checkpoint, local = this.localSyncState();
    this.checkpoint = null;
    const canReuse = base && Object.keys(local).every(k => local[k] === base[k]);
    const conditionalWrite = Boolean(backupFile && canReuse && base.additions.length && base.remote === this.fileSnapshot?.version);
    const backend = backupFile ? await readBackupFile(backupFileBridge(), withoutDriveCredentials, this.fileSnapshot, { conditionalWrite }) : this;
    // Validate the remembered folder while listing its contents. A moved or
    // recreated folder always gets a new listing before we use any files.
    const [folder, listing] = backupFile ? [{ id: null }, backend.listBackupFiles()] : await Promise.all([
      this.findOrCreateBackupFolder(), folderId ? this.listBackupFiles(folderId) : null
    ]);
    this.assertGoogleAuthGeneration(gen);
    const files = backupFile || (listing && folder.id === folderId) ? listing : await backend.listBackupFiles(folder.id);
    this.assertGoogleAuthGeneration(gen);
    this.remoteVersions = new Map(files.map(f => [f.id, f.version]));
    const version = backupFile ? backend.version : this.driveVersion(folder.id);
    let snapshot;
    const commit = async () => {
      this.assertGoogleAuthGeneration(gen);
      snapshot = await backend.commit();
      this.assertGoogleAuthGeneration(gen);
      this.fileSnapshot = snapshot?.version ? snapshot : null;
    };
    const finish = (counts, ids, stable) => {
      this.assertGoogleAuthGeneration(gen);
      const remote = backupFile ? snapshot?.version : this.driveVersion(folder.id);
      if (stable && remote && revision === this.pendingRevision && !this.reviewHistory.error &&
          !this.imageHistory.error && !this.credentialCleanupPayloads.size) {
        this.checkpoint = { ...this.localSyncState(), remote, ids, additions: [], months: counts.months, totalWords: counts.totalWords };
      }
      const lastSynced = new Date().toISOString();
      this.setDriveStatus({ isConnected: true, folderId: folder.id, lastSynced, lastError: null });
      this.isFreshInstall = false;
      return { folderId: folder.id, folderName: backupFile || BACKUP_FOLDER, ...counts, lastSynced };
    };
    const monthlyFiles = new Map(), reviewFiles = [], imageFiles = [], settingsFiles = [];
    for (const f of files) {
      const k = f.appProperties?.kind;
      if (k === 'month' && f.appProperties?.monthYear) (monthlyFiles.get(f.appProperties.monthYear) || monthlyFiles.set(f.appProperties.monthYear, []).get(f.appProperties.monthYear)).push(f);
      else if (k === 'reviews') reviewFiles.push(f); else if (k === 'image-feedback-v2') imageFiles.push(f); else if (k === 'settings') settingsFiles.push(f);
    }
    // Reuse a completed merge only after checking the actual remote versions,
    // exact local records and both history queues. Never guess from timestamps.
    if (canReuse && version && base.remote === version) {
      const updatedFiles = await this.syncAdditions(backend, monthlyFiles, base.additions, gen);
      if (updatedFiles !== null) {
        if (backupFile) await commit();
        const stable = Object.entries(this.localSyncState()).every(([k, value]) => value === local[k]);
        return finish({ months: base.months, totalWords: base.totalWords + base.additions.length,
          restoredWords: 0, createdFiles: 0, updatedFiles, unchanged: !updatedFiles }, base.ids, stable);
      }
    }
    if (conditionalWrite) throw Object.assign(new Error('Recheck the backup before merging.'), { status: 412 });
    const settingsFile = settingsFiles.sort((a, b) => (Date.parse(b.modifiedTime) || 0) - (Date.parse(a.modifiedTime) || 0))[0] || null;
    const payloads = await backend.readBackupFiles([...monthlyFiles.values()].flat().concat(settingsFiles, reviewFiles, imageFiles), gen);
    const remoteByMonth = new Map(), reviewPayloads = [], imagePayloads = [];
    for (const [my, grp] of monthlyFiles) { const list = []; for (const f of grp) list.push({ file: f, payload: payloads.get(f.id) }); remoteByMonth.set(my, list); }
    for (const f of reviewFiles) { const p = payloads.get(f.id); if (Number(p?.schemaVersion) === SCHEMA_VERSION && Array.isArray(p.events)) reviewPayloads.push({ file: f, payload: p }); }
    const newReviews = reviewPayloads.filter(({ file }) => !this.driveCache.get(file.id)?.imported);
    if (newReviews.length) await this.reviewHistory.merge(newReviews.flatMap(({ file, payload }) => payload.events.map(e => ({ ...e, deviceId: e.deviceId || file.appProperties?.deviceId || '' }))));
    for (const { file } of newReviews) {
      const cached = this.driveCache.get(file.id);
      if (cached && !this.reviewHistory.error) cached.imported = true;
    }
    const reviewQueue = this.reviewHistory.queue;
    const localReviewEvents = await this.getReviewEvents();
    for (const f of imageFiles) {
      const p = payloads.get(f.id); if (p?.formatVersion !== 2 || !Array.isArray(p.records)) continue;
      imagePayloads.push({ file: f, payload: p });
      const cached = this.driveCache.get(f.id);
      if (cached?.imported) continue;
      this.assertGoogleAuthGeneration(gen);
      await this.imageHistory.merge(p.records.map(r => ({ ...r, deviceId: r.deviceId || f.appProperties?.deviceId || '' })), p.resetAt);
      if (cached) cached.imported = true;
    }
    const wordSnapshot = this.storage.getItem(KEYS.words), tombSnapshot = this.storage.getItem(KEYS.tombstones);
    const localWords = arrOf(safeJson(wordSnapshot, [])), localTombs = arrOf(safeJson(tombSnapshot, []));
    const allMonths = new Set([...localWords.map(w => w.monthYear), ...localTombs.map(t => t.monthYear), ...remoteByMonth.keys()].filter(Boolean));
    const finalWords = [], finalTombstones = [], isOwn = e => !e.deviceId || e.deviceId === this.deviceId, isOwnFile = ({ file }) => file.appProperties?.deviceId === this.deviceId;
    let createdFiles = 0, updatedFiles = 0, restoredWords = 0;
    const trackUpsert = async (id, changed, name, kind, payload, month = '', properties = {}) => {
      this.assertGoogleAuthGeneration(gen);
      const result = await this.upsertDriveJson(id, changed, folder.id, name, kind, payload, month, properties, backend);
      if (result === 'created') createdFiles++;
      else if (result === 'updated') updatedFiles++;
    };

    const monthlyUploads = [];
    for (const my of allMonths) {
      const wordMap = new Map(), tombMap = new Map(), remotes = remoteByMonth.get(my) || [];
      for (const w of localWords.filter(w => w.monthYear === my).map(w => normalizeStoredWord(w, my, w.source || 'local')).filter(Boolean)) wordMap.set(w.id, w);
      for (const t of localTombs.filter(t => t.monthYear === my).map(t => normalizeTombstone(t, my)).filter(Boolean)) tombMap.set(t.id, t);
      const primaryWords = [], primaryTombs = [];
      for (const { payload } of remotes) {
        if (![1, SCHEMA_VERSION].includes(Number(payload?.schemaVersion)) || payload?.monthYear !== my) continue;
        for (const cand of arrOf(payload.words)) {
          const w = normalizeStoredWord(cand, my, 'drive');
          if (!w) { const rm = normalizeTombstone({ ...cand, deletedAt: new Date().toISOString() }, my); if (rm) tombMap.set(rm.id, rm); continue; }
          if (payload === remotes[0].payload) primaryWords.push(w);
          const ex = wordMap.get(w.id); if (!ex) restoredWords += 1; wordMap.set(w.id, ex ? mergeStoredWord(ex, w) : w);
        }
        for (const cand of arrOf(payload.tombstones)) {
          const t = normalizeTombstone(cand, my);
          if (!t) continue;
          if (payload === remotes[0].payload) primaryTombs.push(t);
          tombMap.set(t.id, mergeTombstone(tombMap.get(t.id), t));
        }
      }
      reconcileMergedMeanings(wordMap, tombMap);
      const mw = [...wordMap.values()].filter(w => !wordIsDeleted(w, tombMap.get(w.id)));
      const mt = [...tombMap.values()], primary = remotes[0];
      finalWords.push(...mw);
      finalTombstones.push(...mt);
      if (!primary || dataSig(mw, mt) !== dataSig(primaryWords, primaryTombs)) {
        monthlyUploads.push(() => trackUpsert(primary?.file.id, true, `Dictionary ${my}.json`, 'month', {
          schemaVersion: SCHEMA_VERSION, app: 'KeepVocab', monthYear: my,
          updatedAt: new Date().toISOString(), words: sortById(mw), tombstones: sortById(mt)
        }, my));
      }
    }
    // Independent months can upload together. Drain each batch before a conflict retry.
    for (let i = 0; i < monthlyUploads.length; i += 4) {
      const results = await Promise.allSettled(monthlyUploads.slice(i, i + 4).map(upload => upload()));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    }

    this.assertGoogleAuthGeneration(gen);
    const localSettings = this.getSettings(), remoteSettingsPayload = payloads.get(settingsFile?.id);
    const remoteSettings = remoteSettingsPayload?.settings || {};
    let settings = mergeDriveSettings(localSettings, remoteSettings, { freshInstall: this.isFreshInstall });
    const pickRec = (l, r) => (r && (this.isFreshInstall || !l || recTs(r) > recTs(l)) ? r : l);
    const remoteGem = sanitizeGeminiBackupRecord(remoteSettingsPayload?.googleAiStudio), chosenGem = pickRec(getGeminiBackupRecord(this.storage), remoteGem);
    const remoteImg = sanitizeImageProviderBackupRecord(remoteSettingsPayload?.imageSearchProvider), chosenImg = pickRec(getImageProviderBackupRecord(this.storage), remoteImg);
    const settingsPayload = { schemaVersion: SCHEMA_VERSION, app: 'KeepVocab', updatedAt: new Date().toISOString(), settings: withoutDriveCredentials(settings), ...(chosenGem ? { googleAiStudio: chosenGem } : {}), ...(chosenImg ? { imageSearchProvider: chosenImg } : {}) };
    if (!settingsFile) { await backend.createJsonFile(folder.id, 'KeepVocab Settings.json', 'settings', settingsPayload); createdFiles += 1; }
    else if (JSON.stringify([remoteSettings || {}, remoteGem || null, remoteImg || null]) !== JSON.stringify([settingsPayload.settings, chosenGem || null, chosenImg || null])) {
      const cleanup = this.credentialCleanupPayloads.get(settingsFile.id);
      if (cleanup?.etag && !/^W\//i.test(cleanup.etag)) { if (await this.updateSettingsBackup(settingsFile.id, settingsPayload)) updatedFiles += 1; }
      else { await backend.updateJsonFile(settingsFile.id, settingsPayload); updatedFiles += 1; }
    }

    const ownRevFiles = reviewPayloads.filter(isOwnFile), ownEvents = mergeReviewEvents(localReviewEvents.filter(isOwn), ...ownRevFiles.map(i => i.payload.events));
    if (ownEvents.length) await trackUpsert(ownRevFiles[0]?.file.id, !ownRevFiles.length || JSON.stringify(mergeReviewEvents(ownRevFiles[0].payload.events)) !== JSON.stringify(ownEvents), `KeepVocab Reviews ${this.deviceId}.json`, 'reviews', { schemaVersion: SCHEMA_VERSION, app: 'KeepVocab', algorithm: 'FSRS-6', deviceId: this.deviceId, updatedAt: new Date().toISOString(), events: ownEvents }, '', { deviceId: this.deviceId });
    await this.archiveLegacyImageLearning(settings.imageLearning);
    const imageQueue = this.imageHistory.queue;
    const ownImages = (await this.imageHistory.all()).filter(isOwn), ownImgFiles = imagePayloads.filter(isOwnFile);
    const parts = Math.max(Math.ceil(ownImages.length / IMAGE_HISTORY_CHUNK), ownImgFiles.length, this.imageHistory.resetAt ? 1 : 0);
    for (let part = 0; part < parts; part++) {
      const key = String(part).padStart(6, '0'), records = ownImages.slice(part * IMAGE_HISTORY_CHUNK, (part + 1) * IMAGE_HISTORY_CHUNK);
      const ex = ownImgFiles.find(({ file }) => file.appProperties?.part === key), payload = { schemaVersion: SCHEMA_VERSION, formatVersion: 2, app: 'KeepVocab', deviceId: this.deviceId, resetAt: this.imageHistory.resetAt, records };
      await trackUpsert(ex?.file.id, !ex || JSON.stringify(mergeImageEvents(ex.payload.records)) !== JSON.stringify(records) || (ex.payload.resetAt || '') !== payload.resetAt, `KeepVocab Photo Choices ${this.deviceId} ${key}.json`, 'image-feedback-v2', payload, '', { deviceId: this.deviceId, part: key });
    }
    this.assertGoogleAuthGeneration(gen);
    for (const [fileId, { payload }] of this.credentialCleanupPayloads) if (await this.updateSettingsBackup(fileId, payload)) updatedFiles += 1;

    if (backupFile) await commit();

    // No awaits between this final local snapshot and persistence.
    const byWord = indexReviewEvents(await this.getReviewEvents());
    const latestLocal = this.localSyncState();
    const stable = wordSnapshot === latestLocal.words && tombSnapshot === latestLocal.tombs &&
      reviewQueue === latestLocal.reviews && imageQueue === latestLocal.images &&
      ['words', 'tombs', 'day', 'settings', 'providers'].every(k => latestLocal[k] === local[k]);
    settings = mergeDriveSettings(this.getSettings(), settings, { freshInstall: this.isFreshInstall });
    const mergedWords = new Map(finalWords.map(w => [w.id, w])), tombstones = new Map(finalTombstones.map(t => [t.id, t]));
    if (latestLocal.words !== wordSnapshot) {
      for (const latest of this.getAllWords()) mergedWords.set(latest.id, mergedWords.has(latest.id) ? mergeStoredWord(mergedWords.get(latest.id), latest) : latest);
    }
    if (latestLocal.tombs !== tombSnapshot) {
      for (const item of this.getTombstones()) tombstones.set(item.id, mergeTombstone(tombstones.get(item.id), item));
    }
    reconcileMergedMeanings(mergedWords, tombstones);
    finalTombstones.splice(0, finalTombstones.length, ...tombstones.values());
    finalWords.splice(0, finalWords.length, ...[...mergedWords.values()].filter(w => !wordIsDeleted(w, tombstones.get(w.id))).map(w => byWord.size ? replayWordFsrsHistory(w, reviewEventsForWord(w, byWord), settings, { sourceFingerprint: sourceDefinitionFingerprint(w) }) : w));
    this.assertGoogleAuthGeneration(gen); this.suppressEvents = true;
    try {
      this.saveWords(finalWords, { silent: true });
      this.saveTombstones(finalTombstones, { silent: true });
      this.write(KEYS.settings, settings);
      if (chosenGem && recTs(chosenGem) >= recTs(getGeminiBackupRecord(this.storage))) restoreGeminiBackupRecord(chosenGem, this.storage);
      if (chosenImg && recTs(chosenImg) >= recTs(getImageProviderBackupRecord(this.storage))) restoreImageProviderBackupRecord(chosenImg, this.storage);
      this.refreshNotebooks();
    } finally { this.suppressEvents = false; }
    const ids = new Set([...mergedWords.keys(), ...tombstones.keys(), ...byWord.keys()]);
    for (const w of finalWords) for (const src of reviewHistorySources(w)) ids.add(src.wordId);
    for (const t of finalTombstones) for (const src of t.deletedSources || []) ids.add(src.wordId);
    return finish({ months: allMonths.size, restoredWords, createdFiles, updatedFiles, totalWords: finalWords.length }, ids, stable);
  }
}

export const driveSync = new DriveSyncService();
