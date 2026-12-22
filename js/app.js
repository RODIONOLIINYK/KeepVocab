import { backupFileBridge } from './services/backupFile.js';
import { getActivePracticeWords, getScheduledPracticeWords } from './services/wordSelection.js?v=18908';
import { setupAddWordModal } from './components/AddWordModal.js?v=18908';
import { startAutomaticUpdateChecks } from './services/appUpdates.js?v=18908';
import { initializeImageLearning } from './services/imageLearning.js?v=18908';
import { initializeMeaningModel } from './services/meaningReference.js';
import { driveSync, usesNativeGoogleAuthorization, DRIVE_SYNC_MIN_INTERVAL_MS, backgroundSyncDelay, shouldPullFromDrive } from './services/driveSync.js?v=18908';
import { hasExampleSenseConflict, sanitizeExistingExamples } from './services/exampleSearch.js?v=18908';
import { playInteractionSound, setInteractionSoundEnabledProvider, setupButtonSounds } from './services/interactionSound.js?v=18908';
import { preloadSpeechVoices } from './services/speechService.js?v=18912';
import { appendStudyMoment, buildReminderSchedule, cancelDailyReminder, formatReminderTime, getReminderStatus, normalizeReminderTime, openReminderSettings, scheduleDailyReminder, sendTestReminder, setupReminderNavigation, supportsReminders } from './services/reminderService.js?v=18908';
import { buildScheduledPracticeSession } from './services/dailySession.js?v=18908';
import { localDateKey } from './utils/dates.js';
import { el } from './utils/html.js';
import { setupMobileViewport } from './utils/mobileViewport.js';
import { backfillLibraryTranslations } from './services/libraryTranslations.js?v=18908';
import { renderLibraryView } from './components/LibraryView.js?v=18908';
import { renderStatsView } from './components/StatsView.js?v=18913';
import { renderSpellingMode, renderChooseWordMode, renderQuickRound } from './components/PracticeModes.js?v=18915';
import { renderVisualMatchMode } from './components/VisualMatchMode.js?v=18915';
import { renderMatchSprintMode, teardownMatchSprintMode } from './components/MatchSprintMode.js?v=18908';
import { renderSpeakingMode, teardownSpeakingMode } from './components/SpeakingMode.js?v=18908';
import { refreshDashboard, renderDashboardView, updateDashboardStreakUI } from './components/DashboardView.js?v=18915';
import { showStreakCelebration } from './components/StreakCelebration.js?v=18917';
import { dismissComboCelebration } from './components/ComboCelebration.js?v=18917';
import { getStreakSummary } from './services/studyActivity.js';
import { renderDailySessionMode, teardownDailySessionMode } from './components/DailySessionMode.js?v=18918';
import { renderFlashcardsMode } from './components/FlashcardsMode.js?v=18915';
import { renderContextQuizMode } from './components/ContextQuizMode.js?v=18915';
import { renderSentenceBuilderMode } from './components/SentenceBuilderMode.js?v=18915';
import { renderUseItMode, teardownUseItMode } from './components/UseItMode.js?v=18918';
import { renderSettingsView, requestImageModelDownload } from './components/SettingsView.js?v=18915';

const $ = id => document.getElementById(id);
const IMMERSIVE = ['quick', 'review', 'spelling', 'choose', 'visual', 'match', 'flashcards', 'context', 'sentence', 'useit', 'library', 'stats', 'settings'];
const VIEWS = { quick: renderQuickRound, review: renderDailySessionMode, library: renderLibraryView, stats: renderStatsView, spelling: renderSpellingMode, choose: renderChooseWordMode, visual: renderVisualMatchMode, match: renderMatchSprintMode, flashcards: renderFlashcardsMode, context: renderContextQuizMode, sentence: renderSentenceBuilderMode, useit: renderUseItMode, speaking: renderSpeakingMode, settings: renderSettingsView };
const TEARDOWNS = { match: teardownMatchSprintMode, speaking: teardownSpeakingMode, useit: teardownUseItMode, review: teardownDailySessionMode };

for (const w of driveSync.getWords()) {
  if (!hasExampleSenseConflict(w.word, w, w.example)) continue;
  const [r] = sanitizeExistingExamples(w.word, [w]);
  driveSync.updateWord(w.id, { example: r.example, exampleSourceUrl: r.exampleSourceUrl, exampleAttribution: r.exampleAttribution, exampleLicense: r.exampleLicense });
}

const initCfg = driveSync.getSettings();
if (typeof initCfg.smartReminderEnabled !== 'boolean' || typeof initCfg.streakReminderEnabled !== 'boolean' || !Array.isArray(initCfg.reviewStartMoments)) {
  driveSync.updateSettings({ smartReminderEnabled: typeof initCfg.smartReminderEnabled === 'boolean' ? initCfg.smartReminderEnabled : true, streakReminderEnabled: typeof initCfg.streakReminderEnabled === 'boolean' ? initCfg.streakReminderEnabled : true, reviewStartMoments: Array.isArray(initCfg.reviewStartMoments) ? initCfg.reviewStartMoments : [] }, { silent: true });
}
let goalCount = initCfg.reviewsDate === localDateKey() ? Number(initCfg.reviewsToday || 0) : 0;
if (initCfg.reviewsDate !== localDateKey()) driveSync.updateSettings({ reviewsDate: localDateKey(), reviewsToday: 0 });
let currentView = 'dashboard', viewEnterTimer = null, navigationRevision = 0, reminderRefreshTimer = null, pendingReminderPermissionRequest = false, lastStreakToastAt = 0;

document.addEventListener('DOMContentLoaded', initApp);

function pulseBadge(node) {
  if (!node) return;
  node.classList.remove('is-celebrating'); void node.offsetWidth; node.classList.add('is-celebrating');
  window.setTimeout(() => node.classList.remove('is-celebrating'), 900);
}

function initApp() {
  document.documentElement.removeAttribute('data-theme');
  preloadSpeechVoices(); setupMobileViewport(); startAutomaticUpdateChecks();
  setInteractionSoundEnabledProvider(() => driveSync.getSettings().soundEnabled !== false);
  setupButtonSounds(); setupNavigation(); setupDriveBackupModal();
  setupAddWordModal({ showToast, onSaved: () => { navigateTo(currentView); queueSmartReminderRefresh({ requestPermission: true }); } });
  setupEngagementSystem();

  window.addEventListener('keepvocab:streak-extended', e => {
    updateDashboardDerivedState(); pulseBadge(document.querySelector('.badge-streak'));
    lastStreakToastAt = Date.now(); showStreakCelebration(e.detail, driveSync.getSettings());
  });
  window.addEventListener('keepvocab:streak-protected', e => {
    const { streak, appliedDates } = e.detail; lastStreakToastAt = Date.now();
    showToast(`${appliedDates.length === 1 ? 'A Streak Freeze' : `${appliedDates.length} Streak Freezes`} kept your ${streak}-day streak alive!`, 'streak');
  });
  window.addEventListener('keepvocab:goal-reached', e => {
    updateDashboardDerivedState(); pulseBadge(document.querySelector('.badge-goal'));
    if (Date.now() - lastStreakToastAt >= 600) showToast(`Daily goal reached! ${Number(e.detail?.completed || 0)}/${Math.max(1, Number(e.detail?.dailyGoal || 20))} exercises complete.`, 'success');
  });

  const streakBadge = document.querySelector('.badge-streak');
  if (streakBadge) {
    streakBadge.setAttribute('role', 'button'); streakBadge.setAttribute('tabindex', '0');
    streakBadge.addEventListener('click', () => navigateTo('stats'));
    streakBadge.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigateTo('stats'); } });
  }
  setupReminderNavigation().catch(err => console.warn('Reminder navigation setup failed.', err));
  setupMonthDropdown(); setupKeyboardShortcuts(); setupAutomaticDriveBackup();
  void resumeRememberedDriveConnection(); setupRemoteProgressRefresh();

  window.addEventListener('keepvocab:progress', () => {
    rememberStudyStart();
    const s = driveSync.getSettings(); goalCount = s.reviewsDate === localDateKey() ? Number(s.reviewsToday || 0) : 0;
    updateGoalDisplay(); updateVisibleDailyProgress(s); queueSmartReminderRefresh({ requestPermission: true });
  });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register(globalThis.keepVocabDesktop || globalThis.Capacitor?.isNativePlatform?.() ? './sw.js?native=1' : './sw.js').catch(err => console.warn('Offline support registration failed.', err));
  }
  window.addEventListener('hashchange', () => navigateTo(window.location.hash.replace('#', '') || 'dashboard'));
  driveSync.ensureStreakProtection();
  navigateTo(window.location.hash.replace('#', '') || 'dashboard');
  renderConnectionState(); updateDashboardDerivedState();
  void initializeMeaningModel().catch(err => console.warn('Meaning model startup failed.', err));
  void initializeImageLearning({ requestDownload: requestImageModelDownload }).catch(() => showToast('Image suggestions could not start. You can still choose photos.', 'error'));
}

function showToast(msg, type = 'success') {
  $('app-toast')?.remove();
  const v = ['streak', 'levelup', 'success'].includes(type) ? type : 'error';
  const icons = { streak: 'fa-fire', levelup: 'fa-wand-magic-sparkles', success: 'fa-circle-check', error: 'fa-circle-exclamation' };
  const toast = el('div', { id: 'app-toast', className: `app-toast ${v === 'levelup' ? 'streak' : v}`, role: 'status' }, el('i', { className: `fa-solid ${icons[v]}`, 'aria-hidden': 'true' }), el('span', { text: String(msg) }));
  document.body.appendChild(toast); playInteractionSound(v);
  setTimeout(() => toast.remove(), ['streak', 'levelup'].includes(v) ? 4800 : 4000);
}

function updateGoalDisplay() {
  const goal = Math.max(1, Number(driveSync.getSettings().dailyGoal || 20));
  if ($('hdr-goal-count')) $('hdr-goal-count').textContent = `${goalCount} / ${goal}`;
  document.querySelector('.badge-goal')?.classList.toggle('is-reached', goalCount >= goal);
}

function updateDashboardDerivedState() {
  const settings = driveSync.getSettings(), s = getStreakSummary(settings);
  goalCount = s.reviewsToday; updateGoalDisplay();
  if ($('hdr-streak-count')) $('hdr-streak-count').textContent = String(s.currentStreak);
  const badge = document.querySelector('.badge-streak');
  if (badge) {
    badge.classList.toggle('is-at-risk', s.atRisk); badge.classList.toggle('is-safe', s.streakSafeToday);
    badge.title = s.atRisk ? `${s.currentStreak}-day streak — ${s.streakRemaining} more ${s.streakRemaining === 1 ? 'exercise' : 'exercises'} before midnight · ${s.bankedFreezes}/${s.maxFreezes} freezes` : `${s.currentStreak}-day streak · ${s.bankedFreezes}/${s.maxFreezes} freezes · View progress`;
    badge.setAttribute('aria-label', badge.title);
  }
  updateVisibleDailyProgress(settings); renderConnectionState();
}

function updateVisibleDailyProgress(settings = driveSync.getSettings()) {
  const goal = Math.max(1, Number(settings.dailyGoal || 20)), done = settings.reviewsDate === localDateKey() ? Math.max(0, Number(settings.reviewsToday || 0)) : 0;
  updateDashboardStreakUI(document, settings, navigateTo);
  if ($('today-progress-count')) $('today-progress-count').textContent = `${done} / ${goal}`;
  const track = $('today-progress-track');
  if (track) { track.setAttribute('aria-valuemax', String(goal)); track.setAttribute('aria-valuenow', String(Math.min(done, goal))); const fill = track.querySelector('span'); if (fill) fill.style.width = `${Math.min(100, Math.round(done / goal * 100))}%`; }
  if ($('stats-today-count')) $('stats-today-count').textContent = `${done}/${goal} today`;
  const input = $('daily-goal-input'); if (input && document.activeElement !== input) input.value = String(goal);
}

function currentSmartReminderPlan(override = {}, now = new Date()) {
  const s = { ...driveSync.getSettings(), ...override }, { reviewsToday, dailyGoal, currentStreak, bankedFreezes, streakSafeToday } = getStreakSummary(s, now), practiceWords = getScheduledPracticeWords(driveSync);
  return buildReminderSchedule({ courseName: 'Vocabulary', practiceRoute: practiceWords.length ? 'review' : 'dashboard', preferredTime: s.reminderTime || '19:00', smartTiming: s.smartReminderEnabled !== false, streakReminderEnabled: s.streakReminderEnabled !== false, reviewMoments: s.reviewStartMoments || [], practiceWords, dueCount: buildScheduledPracticeSession(practiceWords, s, { now }).wordCount, reviewsToday, dailyGoal, streak: currentStreak, bankedFreezes, streakSafeToday, now });
}

function rememberStudyStart(now = new Date()) {
  const s = driveSync.getSettings(); if (s.reviewsDate !== localDateKey(now) || !(Number(s.reviewsToday) > 0)) return;
  const prev = Array.isArray(s.reviewStartMoments) ? s.reviewStartMoments : [], next = appendStudyMoment(prev, now);
  if (next.join('|') !== prev.join('|')) driveSync.updateSettings({ reviewStartMoments: next }, { silent: true });
}

async function refreshSmartReminder({ requestPermission = false, settingsOverride = {} } = {}) {
  if (!supportsReminders()) return { status: 'android-only', plan: null };
  if (!({ ...driveSync.getSettings(), ...settingsOverride }).reminderEnabled) { await cancelDailyReminder(); return { status: 'disabled', plan: null }; }
  const plan = currentSmartReminderPlan(settingsOverride);
  return { ...(await scheduleDailyReminder({ ...plan, streakPlan: plan.streakPlan, practiceReadyPlan: plan.practiceReadyPlan, requestPermission })), plan, streakPlan: plan.streakPlan, practiceReadyPlan: plan.practiceReadyPlan };
}

function queueSmartReminderRefresh({ requestPermission = false } = {}) {
  if (!supportsReminders()) return;
  if (requestPermission) pendingReminderPermissionRequest = true;
  globalThis.clearTimeout(reminderRefreshTimer);
  reminderRefreshTimer = globalThis.setTimeout(() => { const req = pendingReminderPermissionRequest; pendingReminderPermissionRequest = false; refreshSmartReminder({ requestPermission: req }).catch(err => console.warn('Smart reminder refresh failed.', err)); }, 400);
}

function setupEngagementSystem() {
  const modal = $('engagement-settings-modal'), remEn = $('reminder-enabled'), smartEn = $('smart-reminder-enabled'), streakEn = $('streak-reminder-enabled'), remTime = $('reminder-time'), soundEn = $('sound-enabled'), goalIn = $('routine-daily-goal'), sizeIn = $('routine-session-size'), status = $('reminder-delivery-status'), helper = $('reminder-helper'), save = $('btn-save-engagement-settings');
  if (!modal || !remEn || !smartEn || !streakEn || !remTime || !soundEn || !goalIn || !helper || !save) return;
  const hasRem = supportsReminders();
  const deliveryMsg = r => ({
    'permission-required': 'Notifications are blocked. Allow KeepVocab notifications in Android settings, then save your routine.',
    'channel-blocked': 'Practice reminders are blocked. Enable the Practice reminders category in Android settings.',
    unavailable: 'The notification service is unavailable. Install the latest Android build.',
    'test-sent': 'Test sent. Check your notification shade for KeepVocab.',
    'test-scheduled': r.exactAlarm === 'granted' ? 'Test scheduled for one minute from now. Press Home or close the app, then check your notifications.' : 'Background test saved. Press Home or close the app. Android may delay it beyond one minute; allow precise timing for a timed test.'
  }[r.status] || `${r.pendingCount || 0} reminders scheduled. ${r.exactAlarm === 'granted' ? 'Precise timing is allowed.' : 'Android may delay delivery. Allow precise timing for reminders closer to your chosen time.'}`);
  const updateDelivery = async () => { if (!hasRem) return; try { status.textContent = deliveryMsg(await getReminderStatus()); } catch (e) { status.textContent = e.message || 'Cannot check notification delivery.'; } };
  $('android-reminder-settings').hidden = $('android-reminder-note').hidden = !hasRem;
  if (hasRem) { $('routine-description').textContent = 'Let Sprig learn your weekday and weekend rhythm. Three exercises protect your streak, or fewer if your goal is lower.'; $('routine-mascot').src = 'assets/keepvocab-sprig-reminder.webp'; }
  const updateHelper = () => {
    if (!hasRem) { helper.textContent = 'Your goal and sound preferences are saved on this device.'; return; }
    if (!remEn.checked) { helper.textContent = 'Reminders are off. Your progress and app sounds still work normally.'; return; }
    const norm = normalizeReminderTime(remTime.value), plan = currentSmartReminderPlan({ reminderTime: norm, smartReminderEnabled: smartEn.checked, streakReminderEnabled: streakEn.checked, dailyGoal: Number(goalIn.value) });
    const timing = !smartEn.checked ? 'Fixed timing is active.' : plan.time !== norm ? 'Timing learned separately for weekdays and weekends.' : 'Smart timing will learn after three study days; your preferred time is used for now.';
    helper.textContent = `Next plan: ${formatReminderTime(plan.time)} · ${plan.title}. ${timing}${plan.practiceReadyPlan ? ` Practice-ready alert at ${formatReminderTime(plan.practiceReadyPlan.time)} (${plan.practiceReadyPlan.summary}).` : ''}${plan.streakPlan ? ` Streak protection is planned for ${formatReminderTime(plan.streakPlan.time)} if your streak still needs practice.` : ''}`;
  };
  const syncTime = () => { remTime.disabled = smartEn.disabled = streakEn.disabled = !remEn.checked; updateHelper(); };
  const openSettings = ({ enableReminders = false } = {}) => {
    const s = driveSync.getSettings();
    remEn.checked = enableReminders || Boolean(s.reminderEnabled); smartEn.checked = s.smartReminderEnabled !== false; streakEn.checked = s.streakReminderEnabled !== false;
    remTime.value = normalizeReminderTime(s.reminderTime || '19:00'); soundEn.checked = s.soundEnabled !== false;
    goalIn.value = Math.max(1, Math.min(200, Math.round(Number(s.dailyGoal) || 20))); sizeIn.value = Math.max(5, Math.min(50, Math.round(Number(s.practiceSessionSize) || 20)));
    syncTime(); modal.classList.add('active');
    if (hasRem && remEn.checked) refreshSmartReminder({ requestPermission: true }).catch(() => {}).finally(updateDelivery); else updateDelivery();
  };
  const closeSettings = () => modal.classList.remove('active');
  remEn.addEventListener('change', syncTime); [smartEn, streakEn].forEach(c => c.addEventListener('change', updateHelper)); [remTime, goalIn].forEach(c => c.addEventListener('input', updateHelper));
  for (const [id, opts, fail] of [['btn-test-reminder', undefined, 'Could not send a test notification.'], ['btn-test-background-reminder', { delaySeconds: 60 }, 'Could not schedule a background test.']]) {
    $(id).addEventListener('click', async e => { const b = e.currentTarget; b.disabled = true; try { status.textContent = deliveryMsg(await sendTestReminder(opts)); } catch (err) { status.textContent = err.message || fail; } finally { b.disabled = false; } });
  }
  for (const [id, opts] of [['btn-reminder-system-settings', undefined], ['btn-reminder-exact-settings', { exactAlarms: true }]]) {
    $(id).addEventListener('click', async () => { try { await openReminderSettings(opts); await refreshSmartReminder(); await updateDelivery(); } catch (err) { status.textContent = err.message; } });
  }
  document.addEventListener('click', e => {
    const control = e.target.closest('button, a'); if (!control) return;
    if (control.id === 'btn-open-engagement-settings' || control.id === 'settings-routine') openSettings();
    if (control.id === 'settings-notifications') openSettings({ enableReminders: true });
    if (control.id === 'btn-close-engagement-settings' || control.id === 'btn-cancel-engagement-settings') closeSettings();
  });
  save.addEventListener('click', async () => {
    if (!goalIn.reportValidity() || !sizeIn.reportValidity()) return;
    const enabled = hasRem && remEn.checked, time = normalizeReminderTime(remTime.value), smartTiming = smartEn.checked;
    save.disabled = true; save.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving…';
    helper.textContent = enabled ? 'Requesting notification access and scheduling your reminder…' : 'Saving your routine…';
    try {
      driveSync.updateSettings({ ...(hasRem ? { reminderEnabled: enabled, smartReminderEnabled: smartTiming, streakReminderEnabled: streakEn.checked, reminderTime: time } : {}), soundEnabled: soundEn.checked, dailyGoal: Number(goalIn.value), practiceSessionSize: Number(sizeIn.value) });
      const res = !hasRem ? { status: 'sound-only' } : enabled ? await refreshSmartReminder({ requestPermission: true }) : (await cancelDailyReminder(), { status: 'disabled' });
      if (['permission-required', 'channel-blocked', 'unavailable'].includes(res.status)) { status.textContent = deliveryMsg(res); helper.textContent = 'Your routine is saved. Resolve notification access above to receive reminders.'; return; }
      closeSettings(); if (['dashboard', 'settings'].includes(currentView)) navigateTo(currentView);
      const msgs = { scheduled: `${smartTiming ? 'Smart' : 'Daily'} reminder set for ${formatReminderTime(res.plan?.time || time)}.${res.exactAlarm !== 'granted' ? ' Android may delay delivery.' : ''}`, 'permission-required': 'Reminder saved. Enable notification permission in system settings to receive it.', 'android-only': 'Routine saved. Reminders are available in the installed Android app.', 'sound-only': 'Routine saved.' };
      showToast(msgs[res.status] || (enabled ? 'Routine saved.' : 'Daily reminder turned off.'));
    } catch (err) { helper.textContent = err.message || 'The reminder could not be scheduled on this device.'; showToast(helper.textContent, 'error'); }
    finally { save.disabled = false; save.innerHTML = '<i class="fa-solid fa-check"></i> Save routine'; }
  });
  let reminderDay = localDateKey();
  const checkNewDay = views => {
    const today = localDateKey(); if (today === reminderDay) return false;
    reminderDay = today; driveSync.ensureStreakProtection(); updateDashboardDerivedState();
    if (views.includes(currentView)) navigateTo(currentView); return true;
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { checkNewDay(['dashboard', 'stats', 'settings']); queueSmartReminderRefresh(); if (modal.classList.contains('active')) updateDelivery(); } });
  window.addEventListener('focus', queueSmartReminderRefresh);
  globalThis.setInterval(() => { if (checkNewDay(['dashboard'])) queueSmartReminderRefresh(); }, 60_000);
  if (hasRem && driveSync.getSettings().reminderEnabled) refreshSmartReminder().catch(err => console.warn('Smart reminder restore failed.', err));
}

function navigateTo(viewName) {
  dismissComboCelebration(); const navId = ++navigationRevision;
  if (viewName === 'daily' || viewName === 'weak') { viewName = 'review'; if (location.hash === '#daily' || location.hash === '#weak') history.replaceState(null, '', '#review'); }
  if (viewName === 'challenge') viewName = 'choose';
  if (!VIEWS[viewName] && viewName !== 'dashboard') viewName = 'dashboard';
  if (currentView !== viewName) TEARDOWNS[currentView]?.();
  currentView = viewName; if (location.hash !== `#${viewName}`) history.pushState(null, '', `#${viewName}`);
  document.body.classList.toggle('speaking-view', viewName === 'speaking');
  document.body.classList.toggle('dashboard-view', viewName === 'dashboard');
  document.body.classList.toggle('immersive-view', IMMERSIVE.includes(viewName));
  if ($('active-month-label')) $('active-month-label').textContent = driveSync.getActiveNotebook().replace(/ Vocabulary$/, '');
  document.querySelectorAll('.nav-link-item').forEach(l => { const a = l.getAttribute('data-view') === (viewName === 'quick' ? 'review' : viewName); l.classList.toggle('active', a); a ? l.setAttribute('aria-current', 'page') : l.removeAttribute('aria-current'); });
  const container = $('view-container'); if (!container) return;
  if (VIEWS[viewName]) { VIEWS[viewName](container, navigateTo); if (viewName === 'settings') renderConnectionState(); } else { renderDashboardView(container, navigateTo); updateDashboardDerivedState(); }
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' }); container.classList.remove('view-enter');
  if (viewEnterTimer) window.clearTimeout(viewEnterTimer);
  requestAnimationFrame(() => { container.classList.add('view-enter'); viewEnterTimer = window.setTimeout(() => container.classList.remove('view-enter'), 200); });
  if (driveSync.getSettings().translationLanguage === 'uk') {
    void backfillLibraryTranslations(getActivePracticeWords(driveSync)).then(n => { if (n && navId === navigationRevision && currentView === viewName && viewName === 'library' && !container.querySelector('#library-edit-form') && !container.contains(document.activeElement)) navigateTo('library'); }).catch(err => console.warn('Translation hints could not be prepared.', err));
  }
}

const setupNavigation = () => document.querySelectorAll('.nav-link-item').forEach(l => l.addEventListener('click', e => { e.preventDefault(); const v = l.getAttribute('data-view'); location.hash === `#${v}` ? navigateTo(v) : (location.hash = v); }));

const syncedCount = n => `${n} ${n === 1 ? 'word' : 'words'}`;

function setupDriveBackupModal() {
  const modal = $('drive-auth-modal'), btnOAuth = $('btn-modal-oauth'), btnSync = $('btn-sync-drive-now'), status = $('drive-auth-status');
  $('btn-open-drive-auth').addEventListener('click', () => { status.textContent = ''; modal.classList.add('active'); });
  $('btn-close-modal').addEventListener('click', () => modal.classList.remove('active'));
  $('file-backup-help').textContent = usesNativeGoogleAuthorization()
    ? 'In the file picker, open the menu and choose your account under Drive. The Drive app handles cloud sync.'
    : 'Choose a folder in Google Drive for desktop. Drive syncs the file across your devices.';
  const create = $('create-backup-file'), open = $('open-backup-file');
  for (const [button, action] of [[create, 'create'], [open, 'open']]) {
    button.addEventListener('click', async () => {
      create.disabled = open.disabled = btnOAuth.disabled = true;
      status.textContent = 'Choose your backup file…';
      try {
        const result = await driveSync.connectBackupFile(action);
        if (!result) { status.textContent = ''; return; }
        onDriveSynced(result);
        status.textContent = `Synced ${syncedCount(result.totalWords)} with ${result.folderName}. Your storage provider handles cloud upload.`;
        showToast('Automatic file backup connected.');
      } catch (error) {
        status.textContent = error.message;
        renderConnectionState();
      } finally { create.disabled = open.disabled = btnOAuth.disabled = false; }
    });
  }
  btnOAuth.addEventListener('click', async () => {
    create.disabled = open.disabled = true;
    const orig = btnOAuth.innerHTML; btnOAuth.disabled = true; btnOAuth.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Waiting for Google…';
    status.textContent = usesNativeGoogleAuthorization() ? 'Choose the Google account that will store your KeepVocab backup.' : 'Complete authorization in the Google dialog.';
    $('pill-syncing').style.display = 'inline-flex';
    try {
      const r = await driveSync.connectGoogleDrive(); onDriveSynced(r);
      status.textContent = `Backed up ${syncedCount(r.totalWords)} across ${r.months} monthly files in “${r.folderName}”.`; showToast('Google Drive connected. The current screen was left untouched.');
    } catch (e) { renderConnectionState(); status.textContent = e.message; showToast(e.message, 'error'); } finally { create.disabled = open.disabled = btnOAuth.disabled = false; btnOAuth.innerHTML = orig; }
  });
  btnSync.addEventListener('click', async () => {
    const orig = btnSync.innerHTML; btnSync.disabled = true; btnSync.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Syncing…';
    try {
      const r = await runDriveSync();
      status.textContent = `Synced ${syncedCount(r.totalWords)} with ${r.folderName}.`;
      showToast(hasPendingDriveChanges() ? 'Newer changes are queued for backup.' : 'Backup saved.');
    } catch (e) { status.textContent = e.message; showToast(e.message, 'error'); } finally { btnSync.disabled = false; btnSync.innerHTML = orig; }
  });
  $('btn-disconnect-drive').addEventListener('click', () => { driveSync.disconnectGoogleDrive(); cancelDriveTimer(); renderConnectionState(); status.textContent = 'Backup disconnected. Your words remain on this device.'; showToast('Backup disconnected.'); });
}

let automaticSyncTimer = null, timerDueAt = 0, retryAt = 0;
let lastAutomaticDriveSyncAt = 0, automaticSyncRunning = false, driveResumeRunning = false;

function onDriveSynced(result) {
  if (result?.restoredWords) {
    const container = document.getElementById('view-container');
    if (container.querySelector?.('.today-view')) refreshDashboard(container, navigateTo);
    if (container.querySelector?.('.library-view')) container.libraryViewOwner?.refreshBackup?.();
  }
  lastAutomaticDriveSyncAt = Date.now();
  retryAt = 0;
  if (result?.unchanged) {
    renderConnectionState();
    scheduleAutomaticDriveSync();
    return;
  }
  updateDashboardDerivedState();
  queueSmartReminderRefresh();
  scheduleAutomaticDriveSync();
}

async function runDriveSync() {
  document.getElementById('pill-syncing').style.display = 'inline-flex';
  try {
    const result = await driveSync.syncGoogleDrive();
    onDriveSynced(result);
    return result;
  } catch (error) {
    if (error.code === 'DRIVE_AUTH_CANCELLED') throw error;
    const auth = driveSync.getDriveStatus(), transient = !auth.backupFile && driveSync.isTransientNetworkError(error) && !driveSync.isInteractiveAuthError(error);
    retryAt = Date.now() + (transient ? 10_000 : 60_000);
    driveSync.setDriveStatus({ isConnected: auth.isConnected, remembered: auth.remembered, lastError: transient ? null : error.message });
    renderConnectionState();
    throw error;
  } finally { document.getElementById('pill-syncing').style.display = 'none'; }
}
function hasPendingDriveChanges() { return Boolean(driveSync.pendingRevision); }
function canRunAutomaticDriveSync() { const a = driveSync.getDriveStatus(); return Boolean(a.isConnected || a.remembered) && globalThis.navigator?.onLine !== false; }
function cancelDriveTimer() {
  if (automaticSyncTimer) window.clearTimeout(automaticSyncTimer);
  automaticSyncTimer = null;
}
function scheduleAutomaticDriveSync() {
  if (!canRunAutomaticDriveSync() || !hasPendingDriveChanges() || automaticSyncRunning || driveResumeRunning) return;
  const now = Date.now();
  // New words preempt the practice throttle. Coalesce the notebook and feedback writes from the same save.
  const delay = retryAt > now ? retryAt - now : driveSync.pendingRevision.startsWith('add:') ? 50 : backgroundSyncDelay(lastAutomaticDriveSyncAt, now);
  if (automaticSyncTimer && timerDueAt <= now + delay) return;
  cancelDriveTimer();
  timerDueAt = now + delay;
  automaticSyncTimer = window.setTimeout(flushAutomaticDriveSync, delay);
}
async function flushAutomaticDriveSync({ pullRemote = false } = {}) {
  cancelDriveTimer();
  if (!canRunAutomaticDriveSync() || automaticSyncRunning || driveResumeRunning || (!pullRemote && !hasPendingDriveChanges())) return;
  automaticSyncRunning = true;
  try { await runDriveSync(); }
  catch (error) { console.warn('Automatic Drive backup failed.', error); }
  finally { automaticSyncRunning = false; scheduleAutomaticDriveSync(); }
}
function setupAutomaticDriveBackup() {
  const onChange = () => { updateDashboardDerivedState(); queueSmartReminderRefresh(); scheduleAutomaticDriveSync(); };
  window.addEventListener('keepvocab:data-changed', e => {
    if (!e?.detail?.revision) driveSync.markPending(e?.detail?.kind);
    onChange();
  });
  window.addEventListener('storage', e => {
    if (e.key === 'keepvocab_drive_dirty') onChange();
  });
  window.addEventListener('offline', renderConnectionState);
  window.addEventListener('online', () => {
    retryAt = 0;
    if (!driveSync.getDriveStatus().isConnected) void resumeRememberedDriveConnection();
    else void flushAutomaticDriveSync({ pullRemote: true });
  });
  window.addEventListener('pagehide', () => void flushAutomaticDriveSync());
  window.setInterval(scheduleAutomaticDriveSync, DRIVE_SYNC_MIN_INTERVAL_MS);
  scheduleAutomaticDriveSync();
}
function pullRemoteProgress({ resumed = false } = {}) {
  if (!canRunAutomaticDriveSync() || automaticSyncRunning || driveResumeRunning || Date.now() < retryAt) return;
  if (hasPendingDriveChanges() || shouldPullFromDrive(lastAutomaticDriveSyncAt, Date.now(), { resumed })) {
    void flushAutomaticDriveSync({ pullRemote: true });
  }
}

function waitForGoogleIdentity(timeoutMs = 6_000) {
  if (usesNativeGoogleAuthorization() || globalThis.google?.accounts?.oauth2) return Promise.resolve(true);
  return new Promise(resolve => { const t0 = Date.now(); const check = () => globalThis.google?.accounts?.oauth2 ? resolve(true) : Date.now() - t0 >= timeoutMs ? resolve(false) : window.setTimeout(check, 150); check(); });
}

async function resumeRememberedDriveConnection() {
  if (driveResumeRunning || automaticSyncRunning || !canRunAutomaticDriveSync() || Date.now() < retryAt) return;
  renderConnectionState();
  const auth = driveSync.getDriveStatus(); if (!auth.remembered || auth.isConnected) return;
  driveResumeRunning = true; if ($('pill-syncing')) $('pill-syncing').style.display = 'inline-flex';
  try {
    if (!(await waitForGoogleIdentity())) return;
    const result = await driveSync.resumeGoogleDrive(); onDriveSynced(result);
  } catch (err) { retryAt = Date.now() + (driveSync.isTransientNetworkError(err) ? 10_000 : 60_000); console.warn('Drive background renewal is waiting for account confirmation or connectivity.', err); }
  finally { driveResumeRunning = false; renderConnectionState(); scheduleAutomaticDriveSync(); }
}

function renderConnectionState() {
  const banner = $('keep-banner-card'), auth = driveSync.getDriveStatus();
  const active = auth.isConnected || auth.autoBackupActive, file = auth.backupFile;
  const message = auth.lastError || (auth.pending && active
    ? globalThis.navigator?.onLine === false ? 'Saved on this device. Backup resumes when online.' : 'Saved on this device · backup pending'
    : auth.lastSynced ? `Last sync ${new Date(auth.lastSynced).toLocaleString()}` : active ? 'First backup pending' : 'Choose a backup location');
  for (const node of document.querySelectorAll('[data-drive-detail]')) node.textContent = message;
  $('drive-auth-modal').querySelector('[data-drive-detail]').hidden = !auth.remembered;
  $('btn-close-modal').textContent = active ? 'Done' : 'Cancel';
  $('file-backup-actions').hidden = Boolean(auth.remembered || !backupFileBridge());
  $('drive-connection-name').textContent = file || auth.email || 'Google sign-in';
  $('drive-sign-in-hint').textContent = file ? 'Your storage provider handles cloud upload. Open this same file on your other devices.'
    : auth.remembered ? 'Monthly backups in My Drive' : backupFileBridge()
      ? 'For approved accounts using monthly backups. New here? Use a backup file above.'
      : 'Direct sign-in is limited to approved accounts. Use the Android or Mac app to choose a file in your own Drive.';
  if ($('settings-drive-state')) {
    $('settings-drive-state').textContent = auth.lastError ? 'Attention' : active ? 'Connected' : 'Off';
    $('settings-drive-state').classList.toggle('connected', Boolean(active && !auth.lastError));
  }
  if ($('drive-account')) $('drive-account').textContent = file || auth.email || (active ? 'Connected Google account' : 'Not connected');
  if ($('drive-title')) $('drive-title').textContent = auth.lastError ? 'Backup needs attention' : file ? 'File backup active' : active ? 'Drive backup active' : 'Keep your words safe';
  if ($('settings-drive-action')) $('settings-drive-action').textContent = active ? 'Manage backup' : auth.remembered ? 'Reconnect Google Drive' : 'Connect Google Drive';
  banner.hidden = !auth.lastError; banner.className = `keep-banner ${active ? 'connected' : 'disconnected'}`;
  $('banner-icon-el').innerHTML = `<i class="fa-solid ${active ? 'fa-circle-check' : 'fa-cloud-arrow-up'}"></i>`;
  $('banner-text-title').textContent = auth.lastError ? 'Backup needs attention' : active ? 'Google Drive backup active' : auth.remembered ? 'Google Drive needs confirmation' : 'Google Drive backup is off';
  $('banner-text-sub').textContent = message;
  $('pill-connected').style.display = active ? 'inline-flex' : 'none'; $('pill-offline').style.display = active ? 'none' : 'inline-flex'; $('pill-syncing').style.display = 'none';
  $('btn-open-drive-auth').innerHTML = active ? '<i class="fa-solid fa-gear"></i> Manage Sync' : `<i class="fa-brands fa-google-drive"></i> ${auth.remembered ? 'Reconnect Drive' : 'Connect Drive'}`;
  $('btn-modal-oauth').hidden = Boolean(file || (active && !auth.lastError));
  $('drive-connected-actions').hidden = !auth.remembered && !active;
  if ($('stat-last-sync')) $('stat-last-sync').textContent = auth.lastSynced ? new Date(auth.lastSynced).toLocaleString() : 'Not backed up';
  if ($('sync-time-label')) $('sync-time-label').textContent = active ? 'Drive active' : 'Drive off';
}

function setupMonthDropdown() {
  const btn = $('month-dropdown-btn'), menu = $('month-menu'), label = $('active-month-label'); if (!btn || !menu) return;
  label.textContent = driveSync.getActiveNotebook().replace(/ Vocabulary$/, '');
  menu.replaceChildren(...driveSync.getNotebooks().map(nb => el('div', { className: 'month-option', dataset: { notebook: nb.name }, text: nb.name, onClick: () => {
    driveSync.setActiveNotebook(nb.name); label.textContent = nb.name.replace(/ Vocabulary$/, ''); menu.classList.remove('active');
    if (['dashboard', 'library', 'stats'].includes(currentView)) navigateTo(currentView);
    showToast(`Active vocabulary month changed to “${nb.name}”.`);
  } })));
  btn.addEventListener('click', e => { e.stopPropagation(); menu.classList.toggle('active'); });
  document.addEventListener('click', () => menu.classList.remove('active'));
}

function setupKeyboardShortcuts() {
  const openers = new WeakMap(), focusable = m => [...m.querySelectorAll('button, input, textarea, select, a[href], [tabindex]')].filter(n => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length);
  for (const modal of document.querySelectorAll('.modal-backdrop')) {
    new MutationObserver(() => {
      if (modal.classList.contains('active')) {
        if (!openers.has(modal)) { openers.set(modal, document.activeElement); if (!modal.contains(document.activeElement)) (focusable(modal).find(n => n.matches('input, textarea, select')) || focusable(modal)[0])?.focus(); }
      } else { const op = openers.get(modal); openers.delete(modal); if (op?.isConnected) op.focus(); }
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
  }
  document.addEventListener('keydown', e => {
    const modal = [...document.querySelectorAll('.modal-backdrop.active')].at(-1);
    if (modal && e.key === 'Tab') {
      const list = focusable(modal), first = list[0], last = list.at(-1); if (!list.length) return e.preventDefault();
      if (!modal.contains(document.activeElement) || (e.shiftKey && document.activeElement === first) || (!e.shiftKey && document.activeElement === last)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      return;
    }
    if (modal && e.key === 'Escape') { modal.classList.remove('active'); return; }
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !document.activeElement.isContentEditable && e.key === 'Escape') document.querySelectorAll('.modal-backdrop').forEach(m => m.classList.remove('active'));
  });
}

function setupRemoteProgressRefresh() {
  const resumeOrPull = () => { const a = driveSync.getDriveStatus(); if (a.remembered && !a.isConnected) void resumeRememberedDriveConnection(); else pullRemoteProgress({ resumed: true }); };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return resumeOrPull();
    void flushAutomaticDriveSync();
  });
  document.addEventListener('pause', () => void flushAutomaticDriveSync());
  document.addEventListener('resume', resumeOrPull);
  window.addEventListener('focus', resumeOrPull);
  // A fixed interval can miss the next refresh by the duration of a request
  // and wait a whole extra cycle. Wake for the remaining time instead.
  function checkRemote() {
    if (!document.hidden) pullRemoteProgress();
    const elapsed = Math.max(0, Date.now() - lastAutomaticDriveSyncAt);
    const delay = elapsed >= DRIVE_SYNC_MIN_INTERVAL_MS ? DRIVE_SYNC_MIN_INTERVAL_MS : DRIVE_SYNC_MIN_INTERVAL_MS - elapsed;
    window.setTimeout(checkRemote, Math.max(250, delay));
  }
  window.setTimeout(checkRemote, DRIVE_SYNC_MIN_INTERVAL_MS);
  if (driveSync.getDriveStatus().isConnected) pullRemoteProgress({ resumed: true });
}
