import { imageCandidateBudget, saveImageCandidateBudget } from '../services/imagePolicy.js';
import { getFsrsLearningStatus, subscribeFsrsLearning, saveFsrsPreferences } from '../services/fsrsLearning.js';
import { getImageLearningStatus, getImageModelCapability, subscribeImageLearning, enableImageLearning, disableImageLearning, clearImageModelDownloads, resetImagePreferences } from '../services/imageLearning.js?v=18908';
import { getMeaningModelStatus, checkMeaningModelInstalled, subscribeMeaningModel, downloadMeaningModel, removeMeaningModel } from '../services/meaningReference.js';
import { renderModelProgress, paintModelProgress } from '../services/modelStorage.js';
import { getMeaningCorrectionsForTraining } from '../services/localSenseGrouping.js';
import { APP_VERSION, checkAppUpdate, installAppUpdate } from '../services/appUpdates.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { clearGeminiSettings, getGeminiSettings, saveGeminiSettings, testGeminiSettings } from '../services/geminiSettings.js?v=18908';
import { getImageProviderSettings, saveImageProviderSettings } from '../services/imageSearch.js?v=18908';
import { getReminderStatus, supportsReminders } from '../services/reminderService.js?v=18908';
import { getStreakSummary } from '../services/studyActivity.js';
import { downloadFile, escapeHtml, on } from '../utils/html.js';
import { navigateTo as go } from '../utils/navigation.js';

export function requestImageModelDownload({ downloadMB = getImageLearningStatus().downloadMB, capability = getImageModelCapability() } = {}) {
  return new Promise(resolve => {
    const opener = document.activeElement, backdrop = document.createElement('div'), warn = capability.warning || '';
    backdrop.className = 'modal-backdrop active';
    backdrop.innerHTML = `<section class="modal-box" role="dialog" aria-modal="true" aria-labelledby="image-model-title" aria-describedby="image-model-description${warn ? ' image-model-performance-warning' : ''}"><h2 id="image-model-title">Smarter image suggestions</h2><p id="image-model-description">Download optional files (about ${Number(downloadMB) || 0} MB) for better photo suggestions.</p>${warn ? `<p id="image-model-performance-warning" role="note"><strong>Performance warning.</strong> ${escapeHtml(warn)}</p><p>You can download anyway or continue without the image model.</p>` : ''}<p>You can turn this on later in Settings → Local models.</p><div class="engagement-modal-actions"><button type="button" class="status-pill offline" data-decline>Skip</button><button type="button" class="btn-green-solid" data-download>${warn ? 'Download anyway' : 'Download and turn on'}</button></div></section>`;
    let done = false;
    const finish = ok => { if (done) return; done = true; backdrop.remove(); if (opener?.isConnected) opener.focus(); resolve(ok); };
    on(backdrop, '[data-decline]', 'click', () => finish(false)); on(backdrop, '[data-download]', 'click', () => finish(true));
    backdrop.addEventListener('click', e => { if (e.target === backdrop) finish(false); });
    backdrop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } });
    document.body.appendChild(backdrop); backdrop.querySelector('[data-decline]').focus();
  });
}

const heading = (icon, title, desc, state = '', configured = false, expandable = false, stateId = '') => `<span class="settings-icon"><i class="${icon}" aria-hidden="true"></i></span><div><h2>${title}</h2><p>${desc}</p></div>${state || expandable ? `<span class="settings-heading-meta">${state ? `<span ${stateId ? `id="${stateId}"` : ''} class="settings-state ${configured ? 'connected' : ''}">${state}</span>` : ''}${expandable ? '<i class="fa-solid fa-chevron-down settings-chevron" aria-hidden="true"></i>' : ''}</span>` : ''}`;
const langDesc = lang => lang === 'uk' ? 'English definitions with Ukrainian translation hints.' : 'English definitions and exercise prompts.';
const modelOptions = cur => [...new Set([cur, 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'])].map(m => `<option value="${escapeHtml(m)}" ${m === cur ? 'selected' : ''}>${escapeHtml(m.replace('gemini-', 'Gemini ').replace('flash-lite', 'Flash-Lite'))}</option>`).join('');

export function renderSettingsView(container, onNavigate) {
  container.releaseImageLearning?.(); container.releaseMeaningModel?.(); container.releaseFsrsLearning?.();
  const memory = getFsrsLearningStatus(), gemini = getGeminiSettings(), imgProv = getImageProviderSettings(), drive = driveSync.getDriveStatus();
  const settings = driveSync.getSettings(), streak = getStreakSummary(settings), reminders = supportsReminders();
  const pexelsReady = imgProv.provider === 'pexels' && Boolean(imgProv.pexelsApiKey), driveOn = Boolean(drive.autoBackupActive || drive.isConnected), lastSync = drive.lastSynced ? new Date(drive.lastSynced) : null, q = sel => container.querySelector(sel);

  container.innerHTML = `<section class="settings-view" aria-labelledby="settings-heading"><div class="settings-title-row"><button class="status-pill offline" id="settings-back"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Today</button><div><h1 id="settings-heading">Settings</h1><p>Make KeepVocab work for you.</p></div></div><div class="settings-grid">
    <section class="settings-card" data-language-settings><div class="settings-card-heading">${heading('fa-solid fa-language', 'Language', langDesc(settings.translationLanguage))}</div><form id="translation-settings-form" class="settings-form"><label>Learning language<input value="English" readonly aria-readonly="true"></label><label>Translation language<select id="settings-translation-language"><option value="en" ${settings.translationLanguage !== 'uk' ? 'selected' : ''}>English (default)</option><option value="uk" ${settings.translationLanguage === 'uk' ? 'selected' : ''}>Ukrainian · Українська</option></select></label><div class="settings-actions"><button class="btn-green-solid">Save language</button></div><p id="translation-settings-status" class="settings-service-status" role="status" aria-live="polite"></p></form></section>
    <section class="settings-card"><div class="settings-card-heading">${heading('fa-solid fa-arrow-rotate-right', 'Routine & sound', `${Math.max(1, Number(settings.dailyGoal) || 20)} exercises a day · interaction sounds ${settings.soundEnabled === false ? 'off' : 'on'}`)}</div><div class="settings-streak-status ${streak.atRisk ? 'is-at-risk' : ''}"><strong>${streak.atRisk ? `Keep your ${streak.currentStreak}-day streak alive` : streak.streakSafeToday ? 'Your streak is safe today' : 'Build your streak'}</strong><p>${streak.streakSafeToday ? 'Come back tomorrow to keep it growing.' : `Complete ${streak.streakRemaining} more exercise${streak.streakRemaining === 1 ? '' : 's'} before midnight.`} ${streak.bankedFreezes} of ${streak.maxFreezes} Streak Freezes banked${streak.longestStreak > 0 ? ` · Best: ${streak.longestStreak} days` : ''}.</p></div><div class="settings-actions"><button class="status-pill offline" id="settings-routine">Edit routine</button>${reminders ? `<button class="status-pill offline" id="settings-notifications"><i class="fa-solid fa-bell" aria-hidden="true"></i> ${settings.reminderEnabled ? 'Manage reminders' : 'Set up reminders'}</button>` : ''}</div>${reminders ? '<p id="settings-notification-status" class="settings-notification-status" role="status" aria-live="polite">Checking notification access…</p>' : ''}</section>
    <details class="settings-card settings-disclosure"><summary class="settings-card-heading">${heading('fa-solid fa-clock', 'Review timing', 'Choose how often words return.', '', false, true)}</summary><div class="settings-disclosure-body"><form id="memory-settings-form" class="settings-form"><label>Recall target<select id="memory-retention">${[0.8, 0.85, 0.9, 0.92, 0.95, 0.97].map(v => `<option value="${v}" ${Math.abs(memory.config.retention - v) < 0.001 ? 'selected' : ''}>${Math.round(v * 100)}%${v === 0.9 ? ' · recommended starting point' : ''}</option>`).join('')}</select></label><label class="settings-checkbox"><input id="memory-auto-training" type="checkbox" ${memory.config.automaticTraining ? 'checked' : ''}> Adjust timing from my practice</label><p class="settings-privacy">Higher targets mean more frequent reviews. Your daily goal never blocks useful practice.</p><div class="settings-actions"><button class="btn-green-solid">Save review preferences</button></div></form><p id="memory-settings-status" role="status" aria-live="polite"></p></div></details>
    <section class="settings-card"><div class="settings-card-heading">${heading('fa-brands fa-google-drive', 'Google Drive backup', 'Saves your Library, progress, and settings automatically in the background.', driveOn ? 'Connected' : drive.lastError ? 'Attention' : 'Off', driveOn)}</div><div class="settings-detail-list"><div><span>Account</span><strong>${escapeHtml(driveOn ? (drive.email || 'Connected Google account') : 'Not connected')}</strong></div><div><span>Last sync</span><strong>${lastSync && Number.isFinite(lastSync.getTime()) ? escapeHtml(lastSync.toLocaleString()) : 'Not backed up'}</strong></div></div><button class="btn-green-solid" id="settings-drive-action">${driveOn ? 'Manage backup' : drive.remembered ? 'Reconnect Google Drive' : 'Connect Google Drive'}</button>${drive.lastError ? `<p class="settings-error" role="alert">${escapeHtml(drive.lastError)}</p>` : ''}</section>
    <details class="settings-card settings-disclosure"><summary class="settings-card-heading">${heading('fa-solid fa-wand-magic-sparkles', 'AI features', 'Optional feedback, context sentences, and AI Speaking.', gemini.enabled ? 'Configured' : 'Optional', gemini.enabled, true, 'settings-ai-state')}</summary><form id="gemini-settings-form" class="settings-form"><label class="settings-full-width">Google AI Studio API key<div class="key-input-row"><input type="password" id="settings-gemini-key" value="${escapeHtml(gemini.apiKey)}" placeholder="AIza…" autocomplete="off" spellcheck="false"><button type="button" id="settings-toggle-key" aria-label="Show API key" aria-pressed="false"><i class="fa-solid fa-eye" aria-hidden="true"></i></button></div></label><details class="settings-advanced settings-full-width"><summary>Advanced options</summary><label>Everyday AI model<select id="settings-text-model">${modelOptions(gemini.textModel)}</select></label></details><p class="settings-privacy">Your key stays on this device. Model preferences are included in your Drive backup.</p><p class="settings-service-status" id="gemini-settings-status" role="status" aria-live="polite"></p><div class="settings-actions"><button class="btn-green-solid" id="save-gemini-settings">Save and test</button><button type="button" class="status-pill offline" id="remove-gemini-settings" ${gemini.enabled ? '' : 'hidden'}>Remove key</button></div></form></details>
    <details class="settings-card settings-disclosure"><summary class="settings-card-heading">${heading('fa-solid fa-images', 'Vocabulary images', 'Choose where Library photos come from.', pexelsReady ? 'Pexels' : imgProv.provider === 'openverse' ? 'No key needed' : 'Set up', pexelsReady, true, 'settings-images-state')}</summary><form id="image-provider-settings-form" class="settings-form"><label class="settings-full-width">Photo source<select id="settings-image-provider"><option value="pexels" ${imgProv.provider === 'pexels' ? 'selected' : ''}>Pexels</option><option value="openverse" ${imgProv.provider === 'openverse' ? 'selected' : ''}>Public catalogs · no key</option></select></label><label class="settings-full-width" id="settings-pexels-field" ${imgProv.provider === 'openverse' ? 'hidden' : ''}>Pexels API key<div class="key-input-row"><input type="password" id="settings-pexels-key" value="${escapeHtml(imgProv.pexelsApiKey)}" placeholder="Personal Pexels API key" autocomplete="off" spellcheck="false"><button type="button" id="settings-toggle-pexels-key" aria-label="Show Pexels API key" aria-pressed="false"><i class="fa-solid fa-eye" aria-hidden="true"></i></button></div><span class="settings-privacy"><a href="https://www.pexels.com/api/new/" target="_blank" rel="noopener noreferrer">Get a free Pexels key</a></span></label><p class="settings-privacy">Your photo source preference is included in your Drive backup. Your Pexels key stays on this device.</p><p id="image-provider-settings-status" class="settings-service-status" role="status" aria-live="polite"></p><div class="settings-actions"><button class="btn-green-solid">Save photo source</button><button type="button" class="status-pill offline" id="remove-pexels-settings" ${imgProv.pexelsApiKey ? '' : 'hidden'}>Remove Pexels key</button></div></form></details>
    <details class="settings-card settings-disclosure local-models-settings" data-model-downloads><summary class="settings-card-heading">${heading('fa-solid fa-download', 'Local models', 'Download, prepare, and manage offline models.', '', false, true)}</summary><div class="settings-disclosure-body"><p>Download each model when you need it. Installed models work offline; the merge model loads automatically when you open the app.</p>
      <section class="local-model-item" aria-labelledby="merge-model-heading"><h3 id="merge-model-heading">Meaning merging</h3><p>Groups equivalent dictionary meanings. About ${getMeaningModelStatus().downloadMB} MB. <a href="https://huggingface.co/Rodion228huyfogdrun/KeepVocab-meaning-merge-minilm-l6-v7" target="_blank" rel="noopener noreferrer">Model and license</a></p><p id="meaning-model-status" role="status" aria-live="polite"></p>${renderModelProgress('meaning-model-progress', 'Merge model download progress')}<div class="settings-actions"><button class="btn-green-solid" id="download-meaning-model">Download merge model</button><button class="status-pill offline" id="remove-meaning-model">Remove merge model files</button><button class="status-pill offline" id="export-meaning-corrections">Export merge corrections</button></div></section>
      <section class="local-model-item" aria-labelledby="siglip-model-heading"><h3 id="siglip-model-heading">Image suggestions · SigLIP</h3><p>Ranks photos for the selected meaning. About ${getImageLearningStatus().downloadMB} MB. <a href="https://huggingface.co/google/siglip2-base-patch16-256" target="_blank" rel="noopener noreferrer">License</a></p><div class="settings-form image-budget-settings"><label class="settings-full-width" for="settings-image-budget">Images per meaning<select id="settings-image-budget" aria-describedby="image-budget-help">${[3, 6, 9].map(n => `<option value="${n}" ${imageCandidateBudget() === n ? 'selected' : ''}>${n} images · ${n === 3 ? 'word and definition' : `${n / 3} scenes`}</option>`).join('')}</select></label><p class="settings-privacy" id="image-budget-help">The chooser opens after the first three photos are checked.</p></div><p id="image-budget-status" class="settings-service-status" role="status"></p><p id="image-learning-status" role="status" aria-live="polite"></p>${renderModelProgress('image-model-progress', 'SigLIP model download progress')}<div class="settings-actions"><button class="btn-green-solid" id="enable-image-learning">Download SigLIP</button><button class="status-pill offline" id="disable-image-learning">Turn off</button><button class="status-pill offline" id="clear-image-model">Remove downloaded files</button><button class="status-pill offline" id="reset-image-preferences">Reset photo preferences</button></div></section>
      <p class="settings-privacy">Merge corrections stay on this device and can be exported for future training. On macOS and Android, model downloads are removed with the app. In a browser, clear this site's data to remove its downloads.</p></div></details>
    <details class="settings-card settings-disclosure"><summary class="settings-card-heading">${heading('fa-solid fa-download', 'App updates', `KeepVocab ${APP_VERSION}`, '', false, true)}</summary><div class="settings-disclosure-body"><p data-update-status class="settings-service-status" role="status" aria-live="polite">The app checks automatically. Updates keep your Library and progress.</p><div class="settings-actions"><button class="status-pill offline" data-check-update>Check for updates</button><button class="btn-green-solid" data-install-update hidden>Update app</button><a class="status-pill offline" data-update-downloads href="https://github.com/RODIONOLIINYK/KeepVocab/releases/latest" target="_blank" rel="noopener noreferrer" hidden>Open downloads</a></div></div></details>
  </div></section>`;

  const paintLearning = s => {
    const out = q('#image-learning-status'); if (!out) return container.releaseImageLearning?.();
    const pct = Number.isFinite(s.progress) ? ` ${Math.max(0, Math.min(100, Math.round(s.progress)))}%` : '';
    paintModelProgress(q('#image-model-progress'), s);
    out.textContent = !s.enabled ? 'Off.' : s.phase === 'error' ? (s.installed ? 'Image suggestions are unavailable. Try turning them on again.' : 'Download could not finish. Check your connection and retry.') : s.phase === 'loading' ? (s.installed ? 'Getting ready…' : `Downloading…${pct}`) : s.installed ? 'Ready.' : 'Download needed. Tap Download and turn on.';
    q('#disable-image-learning').hidden = !s.enabled; q('#clear-image-model').hidden = !s.installed;
    q('#enable-image-learning').hidden = s.enabled && (s.phase === 'loading' || (s.installed && s.phase !== 'error'));
    q('#enable-image-learning').textContent = s.installed ? (s.enabled && s.phase === 'error' ? 'Try again' : 'Turn on') : (s.phase === 'error' ? 'Retry download' : 'Download SigLIP');
  };
  const paintMeaning = s => {
    const out = q('#meaning-model-status'); if (!out) return container.releaseMeaningModel?.();
    out.textContent = s.message; paintModelProgress(q('#meaning-model-progress'), s);
    const busy = ['downloading', 'loading'].includes(s.phase);
    q('#download-meaning-model').disabled = busy; q('#download-meaning-model').hidden = s.installed && s.phase === 'ready';
    q('#download-meaning-model').textContent = s.installed ? 'Load merge model' : s.phase === 'error' ? 'Retry merge model download' : 'Download merge model';
    q('#remove-meaning-model').disabled = busy; q('#remove-meaning-model').hidden = !s.installed && s.phase !== 'error';
  };
  const paintMemory = s => { const out = q('#memory-settings-status'); if (!out) return container.releaseFsrsLearning?.(); out.textContent = s.config.automaticTraining ? 'Review timing adjusts automatically as you practice.' : 'Automatic timing adjustment is off.'; };

  paintLearning(getImageLearningStatus()); container.releaseImageLearning = subscribeImageLearning(paintLearning);
  paintMeaning(getMeaningModelStatus()); container.releaseMeaningModel = subscribeMeaningModel(paintMeaning);
  paintMemory(memory); container.releaseFsrsLearning = subscribeFsrsLearning(paintMemory);
  void checkMeaningModelInstalled().catch(() => { q('#meaning-model-status').textContent = 'Could not check merge model storage.'; });

  on(container, '#settings-image-budget', 'change', e => { try { saveImageCandidateBudget(e.target.value); q('#image-budget-status').textContent = 'Image budget saved.'; } catch (err) { q('#image-budget-status').textContent = err.message; } });
  on(container, '#download-meaning-model', 'click', async () => { try { await downloadMeaningModel(); } catch (err) { q('#meaning-model-status').textContent = err.message; } });
  on(container, '#remove-meaning-model', 'click', async () => { try { await removeMeaningModel(); } catch (err) { q('#meaning-model-status').textContent = err.message; } });
  on(container, '#export-meaning-corrections', 'click', async () => { try { downloadFile(`keepvocab-meaning-corrections-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await getMeaningCorrectionsForTraining(), null, 2), 'application/json'); } catch (err) { q('#meaning-model-status').textContent = err.message || 'Could not export corrections.'; } });
  const bindLearning = (sel, fn, fail, ok = '') => on(container, sel, 'click', async () => {
    const btn = q(sel); btn.disabled = true;
    try { await fn(); paintLearning(getImageLearningStatus()); if (ok) q('#image-learning-status').textContent = ok; }
    catch { q('#image-learning-status').textContent = fail; } finally { btn.disabled = false; }
  });
  bindLearning('#enable-image-learning', async () => { const download = !getImageLearningStatus().installed, capability = getImageModelCapability(); if (!download || !capability.warning || await requestImageModelDownload({ capability })) await enableImageLearning({ allowMetered: true, download }); }, 'Could not turn on image suggestions. Check your connection and try again.');
  bindLearning('#disable-image-learning', disableImageLearning, 'Could not turn off image suggestions. Try again.');
  bindLearning('#clear-image-model', clearImageModelDownloads, 'Could not remove files. Close other KeepVocab windows and try again.');
  bindLearning('#reset-image-preferences', resetImagePreferences, 'Could not reset photo preferences. Try again.', 'Photo preferences reset.');

  on(container, '#memory-settings-form', 'submit', e => { e.preventDefault(); saveFsrsPreferences({ retention: Number(q('#memory-retention').value), automaticTraining: q('#memory-auto-training').checked }); q('#memory-settings-status').textContent = 'Review preferences saved. Your next reviews will use these settings.'; });
  on(container, '#settings-back', 'click', () => go('dashboard', onNavigate));
  on(container, '#translation-settings-form', 'submit', e => {
    e.preventDefault();
    try {
      const lang = q('#settings-translation-language').value; driveSync.updateSettings({ translationLanguage: lang });
      q('[data-language-settings] .settings-card-heading p').textContent = langDesc(lang);
      q('#translation-settings-status').textContent = lang === 'uk' ? 'Saved. Ukrainian translation hints are on.' : 'Saved. English definitions are selected.';
    } catch (err) { q('#translation-settings-status').textContent = err.message || 'Cannot save the translation language.'; }
  });
  if (reminders) {
    const out = q('#settings-notification-status');
    getReminderStatus().then(r => {
      if (!out.isConnected) return;
      const latest = driveSync.getSettings();
      if (latest.reminderEnabled && r.status === 'ready' && !r.pendingCount) globalThis.dispatchEvent?.(new CustomEvent('keepvocab:data-changed', { detail: { kind: 'reminders' } }));
      out.textContent = r.status === 'permission-required' ? 'Allow notifications in reminder setup.' : r.status === 'channel-blocked' ? 'Practice reminders are blocked in Android settings.' : r.status === 'unavailable' ? 'Update the Android app to enable reminders.' : !latest.reminderEnabled ? 'Reminders are off.' : `${r.pendingCount || 0} reminders scheduled.${r.exactAlarm === 'granted' ? '' : ' Android may delay delivery.'}`;
    }).catch(err => { if (out.isConnected) out.textContent = err.message || 'Cannot check notification access.'; });
  }
  for (const [btnId, inputId, label] of [['#settings-toggle-key', '#settings-gemini-key', 'API key'], ['#settings-toggle-pexels-key', '#settings-pexels-key', 'Pexels API key']]) {
    on(container, btnId, 'click', e => { const inp = q(inputId), shown = inp.type === 'password'; inp.type = shown ? 'text' : 'password'; e.currentTarget.setAttribute('aria-pressed', String(shown)); e.currentTarget.setAttribute('aria-label', `${shown ? 'Hide' : 'Show'} ${label}`); });
  }
  on(container, '#gemini-settings-form', 'submit', async e => {
    e.preventDefault(); const btn = q('#save-gemini-settings'), out = q('#gemini-settings-status'); btn.disabled = true; btn.textContent = 'Testing…'; let saved = false;
    try {
      const ai = saveGeminiSettings({ apiKey: q('#settings-gemini-key').value, textModel: q('#settings-text-model').value }); saved = true;
      q('#settings-ai-state').textContent = ai.enabled ? 'Configured' : 'Optional'; q('#settings-ai-state').classList.toggle('connected', ai.enabled); q('#remove-gemini-settings').hidden = !ai.enabled;
      out.textContent = !ai.enabled ? 'Saved. AI features are off until you add a key.' : await testGeminiSettings(ai) ? 'Connected. Your AI key is working.' : 'Saved, but the AI test returned an unexpected response.';
    } catch (err) { out.textContent = `${saved ? 'Saved. Test failed: ' : ''}${err.message || 'Cannot save AI settings.'}`; } finally { btn.disabled = false; btn.textContent = 'Save and test'; }
  });
  on(container, '#remove-gemini-settings', 'click', () => { try { clearGeminiSettings(); renderSettingsView(container, onNavigate); } catch (err) { q('#gemini-settings-status').textContent = err.message || 'Cannot remove the key.'; } });

  const providerInput = q('#settings-image-provider');
  const syncPexels = () => { const onP = providerInput.value === 'pexels'; q('#settings-pexels-field').hidden = !onP; q('#settings-pexels-key').disabled = !onP; };
  providerInput.addEventListener('change', syncPexels); syncPexels();
  on(container, '#image-provider-settings-form', 'submit', e => {
    e.preventDefault(); const provider = providerInput.value, pexelsApiKey = q('#settings-pexels-key').value.trim(), out = q('#image-provider-settings-status');
    if (provider === 'pexels' && pexelsApiKey.length < 10) { out.textContent = 'Paste your complete Pexels API key.'; return; }
    try {
      saveImageProviderSettings({ provider, pexelsApiKey });
      q('#settings-images-state').textContent = provider === 'pexels' ? 'Pexels' : 'No key needed'; q('#settings-images-state').classList.toggle('connected', provider === 'pexels'); q('#remove-pexels-settings').hidden = !pexelsApiKey;
      out.textContent = provider === 'pexels' ? 'Saved. Library photos will use Pexels.' : 'Saved. Library photos will use public catalogs.';
    } catch (err) { out.textContent = err.message || 'Cannot save image settings.'; }
  });
  on(container, '#remove-pexels-settings', 'click', () => { try { saveImageProviderSettings({ provider: 'openverse', pexelsApiKey: '' }); renderSettingsView(container, onNavigate); } catch (err) { q('#image-provider-settings-status').textContent = err.message || 'Cannot remove the key.'; } });
  on(container, '#settings-drive-action', 'click', () => document.getElementById('btn-open-drive-auth')?.click());

  let availableUpdate = null;
  const updateStatus = q('[data-update-status]'), checkButton = q('[data-check-update]'), installButton = q('[data-install-update]'), downloadsLink = q('[data-update-downloads]');
  checkButton.onclick = async () => {
    checkButton.disabled = true; installButton.hidden = true; downloadsLink.hidden = true; availableUpdate = null; updateStatus.textContent = 'Checking for updates…';
    try {
      const r = await checkAppUpdate(); availableUpdate = r.update; downloadsLink.hidden = r.status !== 'unavailable';
      installButton.hidden = !['available', 'downloaded', 'web-ready'].includes(r.status); installButton.textContent = r.status === 'web-ready' ? 'Reload to update' : 'Update app';
      updateStatus.textContent = availableUpdate ? `Version ${availableUpdate.version} is ready to install.` : r.status === 'web-ready' ? 'An update is ready. Reload when you finish your lesson.' : r.status === 'development' ? 'Development build. Installed apps check for releases automatically.' : r.status === 'unavailable' ? r.message || 'Updates are unavailable for this installation.' : `You are up to date (${r.currentVersion || APP_VERSION}).`;
    } catch (err) { updateStatus.textContent = err.message || 'Cannot check for updates.'; } finally { checkButton.disabled = false; }
  };
  installButton.onclick = async () => {
    installButton.disabled = checkButton.disabled = true; updateStatus.textContent = 'Downloading and verifying the update…';
    const unsub = globalThis.keepVocabDesktop?.onUpdateProgress?.(p => { if (updateStatus.isConnected) updateStatus.textContent = p.status === 'downloading' && p.total > 0 ? `Downloading update… ${Math.min(100, Math.round(p.received / p.total * 100))}%` : p.message || 'Preparing the update…'; });
    try { updateStatus.textContent = (await installAppUpdate(availableUpdate)).message || 'Reloading the updated app…'; }
    catch (err) { updateStatus.textContent = err.message || 'Cannot install the update.'; } finally { unsub?.(); installButton.disabled = checkButton.disabled = false; }
  };
}
