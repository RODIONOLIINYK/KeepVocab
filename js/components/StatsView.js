import { normalizeWordPracticeStats, getActivePracticeWords } from '../services/wordSelection.js?v=18908';
import { readFsrsConfig, getDueWords } from '../services/srsEngine.js?v=18908';
import { driveSync } from '../services/driveSync.js?v=18908';
import { masteryStage, normalizeMastery } from '../services/exerciseResult.js?v=18908';
import { normalizeLearningStats } from '../services/learningStats.js?v=18913';
import { getStreakSummary } from '../services/studyActivity.js';
import { weaknessScore } from '../services/dailySession.js?v=18908';
import { localDateKey } from '../utils/dates.js';
import { escapeHtml, on } from '../utils/html.js';
import { navigateTo as go } from '../utils/navigation.js';

const MILESTONES = [3, 7, 14, 21, 30, 50, 100, 365];

function renderStreakCard(s) {
  const [label, cls] = s.atRisk ? [`${s.streakRemaining} left today`, 'is-at-risk'] : s.streakSafeToday ? ['Safe today', 'is-safe'] : ['Ready to start', 'is-idle'];
  const freezeNote = s.bankedFreezes >= s.maxFreezes ? 'Full protection banked' : `Next freeze at ${s.nextFreezeAtStreak}-day streak`;
  const best = Math.max(s.currentStreak, s.longestStreak);
  const cells = s.monthWindow.map(d => {
    const tip = d.status === 'frozen' ? `${d.dateKey}: Protected by Streak Freeze` : `${d.dateKey}: ${d.count} exercise${d.count === 1 ? '' : 's'}${d.isGoalReached ? ' (goal reached)' : d.isStreakDay ? ' (streak earned)' : ''}`;
    return `<span class="heatmap-cell lvl-${d.intensity}${d.isFrozen ? ' is-frozen' : ''}${d.isToday ? ' is-today' : ''}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">${d.isFrozen ? '<i class="fa-solid fa-shield-halved" aria-hidden="true"></i>' : ''}</span>`;
  }).join('');
  const badges = MILESTONES.map(d => {
    const done = best >= d, next = !done && s.nextMilestone === d;
    return `<div class="milestone-badge${done ? ' is-achieved' : ''}${next ? ' is-next' : ''}"><span class="milestone-icon"><i class="fa-solid ${done ? 'fa-circle-check' : next ? 'fa-fire' : 'fa-lock'}" aria-hidden="true"></i></span><strong>${d}d</strong><small>${done ? 'Unlocked' : next ? `${s.daysToMilestone}d left` : 'Milestone'}</small></div>`;
  }).join('');
  return `<article class="spec-card streak-stats-card" aria-labelledby="streak-rhythm-heading"><div class="today-section-heading"><div><span class="eyebrow">Habit momentum</span><h2 id="streak-rhythm-heading">Streak &amp; consistency</h2></div><span class="streak-status-chip ${cls}"><i class="fa-solid fa-fire" aria-hidden="true"></i> ${label}</span></div><div class="streak-overview-grid"><div><span>Current streak</span><strong>${s.currentStreak} ${s.currentStreak === 1 ? 'day' : 'days'}</strong><small>${s.currentStreak > 0 ? `${s.daysToMilestone}d to ${s.nextMilestone}d milestone` : `Finish ${s.streakRemaining} more to start`}</small></div><div><span>Longest streak</span><strong>${s.longestStreak} ${s.longestStreak === 1 ? 'day' : 'days'}</strong><small>Personal record</small></div><div><span>Last 28 days</span><strong>${s.activeDaysLast28} / 28</strong><small>Active study days</small></div><div><span>Streak Freezes</span><strong>${s.bankedFreezes} / ${s.maxFreezes}</strong><small>${escapeHtml(freezeNote)}</small></div></div><div class="streak-heatmap-section"><div class="streak-heatmap-heading"><span>Last 28 days</span><div class="streak-heatmap-legend" aria-hidden="true"><span>Less</span>${[0, 1, 2, 3, 4].map(i => `<i class="heatmap-cell lvl-${i}"></i>`).join('')}<span>More</span><i class="heatmap-cell is-frozen"></i><span>Freeze</span></div></div><div class="streak-heatmap" role="img" aria-label="${s.activeDaysLast28} active days in the last 28 days">${cells}</div></div><div class="streak-milestones-section"><span class="eyebrow">Milestones</span><div class="streak-milestones">${badges}</div></div></article>`;
}

export function renderStatsView(container, onNavigate) {
  const words = driveSync.getWords(), settings = driveSync.getSettings(), stats = normalizeLearningStats(settings);
  const active = getActivePracticeWords(driveSync);
  const due = getDueWords(active).length, mastery = words.map(normalizeMastery), goal = Math.max(1, Number(settings.dailyGoal || 20));
  const activity = settings.reviewActivity || {}, today = settings.reviewsDate === localDateKey() ? Number(settings.reviewsToday || 0) : 0;
  const weekly = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - (6 - i)); return { label: d.toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2), count: Number(activity[localDateKey(d)] || 0) }; });
  const maxAct = Math.max(1, ...weekly.map(d => d.count)), retention = Math.round(readFsrsConfig(settings).retention * 100);
  const days = w => w.srs?.cards?.recall?.scheduled_days ?? w.srs?.scheduledDays ?? Math.max(0, (Date.parse(w.nextReviewDate) - Date.parse(w.lastReviewedAt || w.createdAt)) / 86400000);
  const groups = [['Learning today', d => d < 1], ['1–6 days', d => d >= 1 && d < 7], ['1–4 weeks', d => d >= 7 && d < 30], ['1 month or longer', d => d >= 30]].map(([label, fn]) => ({ label, count: words.filter(w => fn(days(w))).length }));
  const maxG = Math.max(1, ...groups.map(g => g.count));
  const quick = active.length && !due && !getStreakSummary(settings).streakSafeToday;
  const metrics = [['Saved', words.length, 'vocabulary cards'], ['Recognized', mastery.filter(m => ['recognized', 'recalled', 'context', 'productive'].includes(masteryStage(m))).length, 'meaning identified'], ['Recalled unaided', words.filter(w => normalizeWordPracticeStats(w).unaidedRecalled > 0).length, 'produced from memory'], ['Used in context', mastery.filter(m => ['context', 'productive'].includes(masteryStage(m))).length, 'understood in a situation'], ['Used productively', mastery.filter(m => m.productive >= .65).length, 'own sentences'], ['Used while speaking', mastery.filter(m => m.speaking >= .65).length, 'activated with Mira']];
  container.innerHTML = `<section class="full-view-stack progress-view" aria-labelledby="progress-heading"><div class="progress-hero"><div><span class="eyebrow">Your learning over time</span><h1 id="progress-heading">Your progress</h1><p>See how often you practice and which words you can recall.</p></div><button class="btn-green-solid" id="progress-workout">${due ? `Review ${due} due` : quick ? 'Quick round' : 'Back to Today'}</button></div><div class="progress-mastery-grid">${metrics.map(([l, v, s]) => `<article><span>${l}</span><strong>${v}</strong><small>${s}</small></article>`).join('')}</div>${renderStreakCard(getStreakSummary(settings))}<div class="progress-detail-grid"><article class="spec-card"><div class="today-section-heading"><div><span class="eyebrow">Last 7 days</span><h2>${weekly.reduce((s, d) => s + d.count, 0)} exercises</h2></div><details class="goal-subtle-edit"><summary id="stats-today-count">${today}/${goal} today</summary><form id="daily-goal-form" class="goal-subtle-form"><label for="daily-goal-input">Daily target</label><input type="number" id="daily-goal-input" min="1" max="200" value="${goal}" aria-label="Daily exercise goal"><button class="status-pill offline">Save</button></form><p id="goal-save-message" class="goal-subtle-message" role="status" aria-live="polite"></p></details></div><div class="activity-chart">${weekly.map(d => `<div title="${d.count} exercises"><span>${d.count || ''}</span><i style="height:${d.count ? Math.max(18, Math.round(d.count / maxAct * 120)) : 8}px"></i><small>${d.label}</small></div>`).join('')}</div></article><article class="spec-card progress-outcomes"><span class="eyebrow">Learning outcomes</span><div><span>Sessions completed</span><strong>${stats.sessionsCompleted}</strong></div><div><span>Weak words improved</span><strong>${stats.weakWordsImproved}</strong></div><div><span>Speaking minutes</span><strong>${Math.round(stats.speakingMinutes)}</strong></div><div><span>Weak words now</span><strong>${words.filter(w => weaknessScore(w) > 0).length}</strong></div></article></div><article class="spec-card algorithm-details"><div class="today-section-heading"><div><span class="eyebrow">Scheduling detail</span><h2>Recall intervals</h2></div><span>Mastered words still return</span></div><div class="box-distribution">${groups.map(g => `<div><span>${g.label}</span><i><b style="width:${Math.round(g.count / maxG * 100)}%"></b></i><strong>${g.count}</strong></div>`).join('')}</div><p class="section-helper">FSRS-6 schedules recall against a ${retention}% target. Recognition and answers with hints have separate memory states. Older words keep their saved review dates until reviewed.</p></article></section>`;
  on(container, '#progress-workout', 'click', () => go(due ? 'review' : quick ? 'quick' : 'dashboard', onNavigate));
  on(container, '#daily-goal-form', 'submit', e => {
    e.preventDefault();
    const val = Math.max(1, Math.min(200, Number(container.querySelector('#daily-goal-input').value) || 20));
    driveSync.updateSettings({ dailyGoal: val });
    renderStatsView(container, onNavigate);
    container.querySelector('.goal-subtle-edit').open = true;
    container.querySelector('#daily-goal-input').focus();
    container.querySelector('#goal-save-message').textContent = `Saved: ${val}/day.`;
  });
}
