import { dailyChallenge } from '../services/challenges.js';
import { renderStreakWeekStrip } from './StreakCelebration.js?v=18917';
import { ensureDailyStudyPlan, getActivePracticeWords, getScheduledPracticeWords } from '../services/wordSelection.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { buildScheduledPracticeSession, evaluateDailyStudyPlan } from '../services/dailySession.js?v=18908';
import { masteryStage, normalizeMastery } from '../services/exerciseResult.js?v=18908';
import { completedExercisesToday } from '../services/learningStats.js?v=18908';
import { getStreakSummary } from '../services/studyActivity.js';
import { escapeHtml, on } from '../utils/html.js';
import { navigateTo as go } from '../utils/navigation.js';

const MODES = [
  ['sentence', 'fa-align-left', 'Build Sentence', 'Assemble short phrase tiles'], ['context', 'fa-book-open-reader', 'Context', 'Complete real situations'],
  ['spelling', 'fa-headphones', 'Listen & Spell', 'Recall from sound'], ['useit', 'fa-pen-nib', 'Use It', 'Create your own sentence'],
  ['flashcards', 'fa-clone', 'Flashcards', 'Reveal, listen, and self-rate'], ['choose', 'fa-list-check', 'Choose Word', 'Recognize exact meanings'],
  ['visual', 'fa-images', 'Visual Match', 'Learn through visual concepts'], ['match', 'fa-stopwatch', 'Match Sprint', 'Contrast words quickly']
];
const COMPOSITION = [['typed-recall', 'fa-keyboard', 'recall'], ['sentence-builder', 'fa-align-left', 'sentence'], ['listening-recall', 'fa-headphones', 'listen'], ['context-cloze', 'fa-book-open-reader', 'context'], ['image-recognition', 'fa-images', 'visual'], ['use-it', 'fa-pen-nib', 'use it']];
let refreshTimer;
const plural = (n, noun = 'word') => `${n} ${noun}${n === 1 ? '' : 's'}`;
const timeLabel = v => new Date(v).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function streakMilestoneCopy(s) {
  if (s.bankedFreezes >= s.maxFreezes) return 'Both freezes saved';
  return s.currentStreak < 3 ? 'First freeze at 3 days' : `Next freeze at ${s.nextFreezeAtStreak} days`;
}

export function streakPrompt(s) {
  if (s.goalReachedToday) return 'Daily goal reached';
  if (s.streakSafeToday) return 'Streak safe for today';
  const action = s.currentStreak ? 'keep your streak' : s.longestStreak ? 'restart your streak' : 'start a streak';
  return `${plural(s.streakRemaining, 'exercise')} to ${action}`;
}

const streakState = s => [s.currentStreak, s.streakRemaining, s.goalReachedToday, s.bankedFreezes,
  ...s.weekWindow.map(day => `${day.dateKey}-${day.status}-${day.count}`)].join('/');

export function updateDashboardStreakUI(root, settings, onNavigate) {
  const view = root.querySelector('.today-view');
  if (view && view.dataset.streakState !== streakState(getStreakSummary(settings))) {
    // Defer until any synchronous settings and plan updates have settled.
    queueMicrotask(() => {
      if (view.isConnected) refreshDashboard(view.parentElement, onNavigate);
    });
  }
}

export function refreshDashboard(container, onNavigate) {
  const focus = globalThis.document?.activeElement, inView = container.contains?.(focus);
  const id = inView ? focus.id : null, mode = inView ? focus.dataset?.practiceView : null;
  const planOpen = container.querySelector('.study-plan')?.open;
  renderDashboardView(container, onNavigate);
  const plan = container.querySelector('.study-plan');
  if (planOpen && plan) plan.open = true;
  if (!inView) return;
  const next = id ? container.querySelector(`#${id}`) : mode
    ? [...container.querySelectorAll('[data-practice-view]')].find(b => b.dataset.practiceView === mode)
    : plan?.querySelector('summary');
  (next || container.querySelector('.today-primary-cta'))?.focus({ preventScroll: true });
}

export function dashboardWorkoutState(session, plan, hasWords) {
  if (session.exercises.length) return { heading: 'Ready to practice', description: `${plural(session.wordCount)} ready now · about ${session.estimatedMinutes} min.${plan.waitingTodayCount ? ` ${plural(plan.waitingTodayCount)} will be ready later.` : ''}`, action: plan.practicedTodayCount > 0 ? 'Continue practice' : 'Start practice', state: 'ready' };
  if (plan.waitingTodayCount) return { heading: 'Next review later today', description: `${plural(plan.waitingTodayCount)} scheduled later today. ${plan.nextReadyAt ? `Next review at ${timeLabel(plan.nextReadyAt)}.` : 'They will appear at the next review.'} Spacing your practice helps it stick.`, action: 'Explore your library', state: 'waiting' };
  if (plan.isPlanComplete) return { heading: 'Study plan complete', description: `You finished ${plural(plan.completedTodayCount)} in today’s plan. ${plan.reviseTomorrowCount ? `${plural(plan.reviseTomorrowCount)} scheduled for the next study day.` : 'Your next plan starts at 8:00 AM.'}`, action: 'Explore your library', state: 'complete' };
  return hasWords ? { heading: 'You’re all caught up.', description: 'Your words are resting. A fresh plan arrives at 8:00 AM. You can explore your library anytime.', action: 'Explore your library', state: 'resting' }
    : { heading: 'Start with one word', description: 'Save a word you want to remember. We’ll help you learn it, then bring it back at the right time.', action: 'Add your first word', state: 'empty' };
}

export function renderChallenge(settings) {
  const { answered, correct, recalled, remaining, days, badge, next } = dailyChallenge(settings);
  const tasks = [['fa-flag-checkered', 'Finish 3 exercises', answered, 3],
    ['fa-bullseye', 'Get 2 right', correct, 2], ['fa-keyboard', 'Recall 1 without hints', recalled, 1]];
  return `<section class="spec-card daily-challenge" aria-labelledby="challenge-heading">
    <div class="challenge-heading">
      <h2 id="challenge-heading">${remaining ? 'Daily challenge' : 'Daily challenge complete!'}</h2>
      ${remaining ? '<button class="text-action" data-practice-view="recall">Practice recall <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>' : '<strong>See you tomorrow</strong>'}
    </div>
    <ul>${tasks.map(([icon, label, count, goal]) => `<li class="${count === goal ? 'earned' : ''}">
      <i class="fa-solid ${count === goal ? 'fa-circle-check' : icon}" aria-hidden="true"></i>
      <span>${label}</span><strong>${count}/${goal}</strong></li>`).join('')}</ul>
    <div class="challenge-week">
      <span>${badge ? `<b class="badge-${badge.toLowerCase()}">${badge}</b> ` : ''}${days}/7 days complete this week</span>
      <span>${next}</span>
    </div>
  </section>`;
}

export function renderDashboardView(container, onNavigate) {
  clearTimeout(refreshTimer);
  const active = getActivePracticeWords(driveSync), practice = getScheduledPracticeWords(driveSync);
  const wordCount = new Set(active.map(w => String(w.word || '').trim().toLowerCase())).size;
  const settings = ensureDailyStudyPlan(driveSync), session = buildScheduledPracticeSession(practice, settings);
  const plan = session.dailyPlan || evaluateDailyStudyPlan(practice, settings), notebook = escapeHtml(driveSync.getActiveNotebook().replace(/ Vocabulary$/, ''));
  const doneToday = completedExercisesToday(settings), goal = Math.max(1, Number(settings.dailyGoal || 20)), progress = Math.min(100, Math.round(doneToday / goal * 100));
  const streak = getStreakSummary(settings), auth = driveSync.getDriveStatus(), driveOn = auth.autoBackupActive || auth.isConnected;
  const stages = active.reduce((c, w) => ((c[masteryStage(normalizeMastery(w))] += 1), c), { seen: 0, recognized: 0, recalled: 0, context: 0, productive: 0 });
  const workout = dashboardWorkoutState(session, plan, practice.length > 0);
  const hasWords = active.length > 0, quick = hasWords && !streak.streakSafeToday;
  const mascot = streak.streakSafeToday ? 'assets/keepvocab-sprig-celebrate.webp' : 'assets/keepvocab-sprig-thinking.webp';
  const kicker = !hasWords ? 'Your vocabulary' : streak.currentStreak ? `${streak.currentStreak}-day streak` : streak.longestStreak ? 'Welcome back' : 'Quick start';
  const heading = hasWords ? streakPrompt(streak) : workout.heading;
  const description = quick
    ? session.exercises.length ? 'Any practice mode counts. Finish before midnight.' : 'Your scheduled words are resting. A quick round keeps their review dates in place.'
    : workout.description;
  const primary = quick ? 'Quick round' : workout.action;
  const modeCounts = COMPOSITION.map(([t, icon, label]) => ({ icon, label, count: session.exercises.filter(e => e.exerciseType === t).length })).filter(m => m.count);
  const buckets = [['revise', 'fa-rotate', plan.reviseTodayCount, 'Review today', 'Bring familiar words back'], ['learn', 'fa-seedling', plan.learnTodayCount, 'Learn today', 'Make room for something new'], ['tomorrow', 'fa-calendar-check', plan.reviseTomorrowCount, 'Review tomorrow', 'Scheduled for the next study day']];
  container.innerHTML = `<section class="today-view" data-streak-state="${streakState(streak)}" aria-labelledby="today-heading">
    <div class="content-title-row today-title-row">
      <div><span class="eyebrow"><i class="fa-solid fa-book-bookmark" aria-hidden="true"></i> ${notebook}</span><h1 id="today-heading">Today</h1></div>
      <div class="today-title-actions">
      <button class="status-pill offline backup-launch" id="today-backup" aria-label="Google Drive backup"><i class="fa-brands fa-google-drive" aria-hidden="true"></i><span>Backup</span></button>
      <button class="status-pill offline today-settings-button" id="today-settings" aria-label="Settings"><i class="fa-solid fa-sliders" aria-hidden="true"></i><span>Settings</span></button></div>
    </div>
    <div class="today-focus${hasWords ? '' : ' is-empty'}">
      <article class="spec-card daily-workout-card is-${workout.state}" aria-labelledby="workout-heading">
        <div class="daily-workout-copy">
          <div class="daily-kicker-row"><span class="daily-kicker" id="today-streak-pill"><i class="fa-solid ${hasWords ? 'fa-fire' : 'fa-seedling'}" aria-hidden="true"></i> ${kicker}</span></div>
          <h2 id="workout-heading">${escapeHtml(heading)}</h2>
          <p class="daily-workout-meta">${escapeHtml(description)}</p>
          <div class="daily-workout-actions">
            <button class="today-primary-cta" id="${quick ? 'start-quick' : 'start-daily-session'}"><span>${primary}</span><i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>
            ${quick && session.exercises.length ? `<button class="status-pill offline" id="start-daily-session">${workout.action} · ${session.estimatedMinutes} min</button>` : ''}
          </div>
        </div>
        <div class="daily-workout-mascot"><img src="${mascot}" alt="" width="640" height="640"></div>
      </article>
      ${hasWords ? `<section class="spec-card today-progress-card" aria-labelledby="today-streak-heading">
        <div class="week-title"><h2 id="today-streak-heading">Last 7 days</h2><strong id="week-count">${streak.activeDaysLast7} of 7 days active</strong></div>
        <div class="streak-week-strip" id="today-streak-week" role="list" aria-label="Last 7 days">${renderStreakWeekStrip(streak.weekWindow)}</div>
        <div class="today-freezes" title="A freeze automatically protects a missed day">
          <i class="fa-solid fa-shield-halved" aria-hidden="true"></i>
          <strong id="today-freeze-pill">${streak.bankedFreezes}/${streak.maxFreezes} freezes</strong>
          <small id="today-milestone-note">${escapeHtml(streakMilestoneCopy(streak))}</small>
        </div>
        <div class="today-goal-subtle">
          <div class="today-goal-row"><button id="btn-open-engagement-settings" aria-label="Edit daily goal and routine">Daily exercise goal <i class="fa-solid fa-pen-nib" aria-hidden="true"></i></button><strong id="today-progress-count">${doneToday} / ${goal}</strong></div>
          <div class="today-progress-track" id="today-progress-track" role="progressbar" aria-label="Daily exercise goal" aria-valuemin="0" aria-valuemax="${goal}" aria-valuenow="${Math.min(doneToday, goal)}"><span style="width:${progress}%"></span></div>
        </div>
      </section>` : ''}
    </div>
    ${hasWords ? renderChallenge(settings) : ''}
    ${hasWords ? `<details class="spec-card study-plan">
      <summary><i class="fa-solid fa-calendar-check" aria-hidden="true"></i><strong>Study plan</strong><span>${session.wordCount ? `${plural(session.wordCount)} ready now` : plan.waitingTodayCount ? `${plural(plan.waitingTodayCount)} later today` : 'No reviews due'}</span><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>
      <div class="daily-plan-overview">
        <div class="daily-plan-heading"><h3>${plan.completedTodayCount} of ${plan.plannedTodayCount} words complete</h3><span>New plan at 8:00 AM</span></div>
        <p>${escapeHtml(workout.description)}</p>
        ${modeCounts.length ? `<div class="workout-composition">${modeCounts.map(m => `<span><i class="fa-solid ${m.icon}" aria-hidden="true"></i> ${m.count} ${m.label}</span>`).join('')}</div>` : ''}
        <div class="daily-plan-buckets" role="group" aria-label="Daily study plan">${buckets.map(([k, i, c, t, copy]) => `<div class="daily-plan-bucket ${k}"><span class="bucket-icon"><i class="fa-solid ${i}" aria-hidden="true"></i></span><strong>${c}</strong><div><span>${t}</span><small>${copy}</small></div></div>`).join('')}</div>
      </div>
    </details>` : ''}
    <div class="today-grid${hasWords ? '' : ' is-empty'}">
      ${hasWords ? `<section class="spec-card practice-launchpad" aria-labelledby="practice-heading"><div class="card-header-bar"><div><h2 id="practice-heading">Practice by skill</h2></div><i class="fa-solid fa-dumbbell" aria-hidden="true"></i></div><div class="practice-quick-grid">${MODES.map(([view, icon, title, copy], i) => `<button class="practice-quick-card" style="--i:${i}" data-practice-view="${view}"><i class="fa-solid ${icon}" aria-hidden="true"></i><span><strong>${title}</strong><small>${copy}</small></span><i class="fa-solid fa-chevron-right" aria-hidden="true"></i></button>`).join('')}</div></section>` : ''}
      <aside class="today-insights">
        <section class="spec-card today-insight-card"><div class="card-header-bar"><h2>Your vocabulary</h2><i class="fa-solid fa-book-open" aria-hidden="true"></i></div><div class="today-section-heading"><div><h3>${wordCount} saved ${wordCount === 1 ? 'word' : 'words'}</h3><small>${plural(active.length, 'tracked meaning')} in ${notebook}</small></div></div><div class="mastery-mini-list"><div><span>Recognized</span><strong>${stages.recognized + stages.recalled + stages.context + stages.productive}</strong></div><div><span>Reliably recalled</span><strong>${stages.recalled + stages.context + stages.productive}</strong></div><div><span>Used in context</span><strong>${stages.context + stages.productive}</strong></div><div><span>Used productively</span><strong>${stages.productive}</strong></div></div><button class="text-action" data-practice-view="stats">See your progress <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button></section>
        <section class="spec-card today-insight-card compact"><span class="cloud-dot ${driveOn ? 'connected' : auth.lastError ? 'error' : ''}"><i class="fa-solid fa-cloud" aria-hidden="true"></i></span><div><strong id="drive-title">${driveOn ? 'Drive backup active' : auth.lastError ? 'Backup needs attention' : 'Keep your words safe'}</strong><small data-drive-detail>${escapeHtml(driveOn ? `Auto-sync on · ${auth.lastSynced ? `Last sync ${new Date(auth.lastSynced).toLocaleDateString()}` : 'saving in background'}` : auth.lastError || 'Choose a backup location')}</small></div><button class="icon-action" id="dashboard-drive-settings" aria-label="Open backup settings"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i></button></section>
      </aside>
    </div></section>`;
  on(container, '#start-quick', 'click', () => go('quick', onNavigate));
  on(container, '#start-daily-session', 'click', () => session.exercises.length ? go('review', onNavigate) : practice.length ? go('library', onNavigate) : document.getElementById('btn-header-quick-add')?.click());
  container.querySelectorAll('[data-practice-view]').forEach(button => button.addEventListener('click', () => go(button.dataset.practiceView, onNavigate)));
  on(container, '#today-settings', 'click', () => go('settings', onNavigate));
  for (const button of ['#today-backup', '#dashboard-drive-settings']) {
    on(container, button, 'click', () => document.getElementById('btn-open-drive-auth')?.click());
  }
  const refreshAt = Math.min(...[plan.nextReadyAt, plan.nextEvaluationAt].map(v => Date.parse(v || '')).filter(Number.isFinite));
  if (Number.isFinite(refreshAt)) {
    refreshTimer = setTimeout(() => {
      if (!container.querySelector('.today-view')) return;
      refreshDashboard(container, onNavigate);
    }, Math.max(1000, Math.min(2147483647, refreshAt - Date.now() + 100)));
    refreshTimer.unref?.();
  }
}
