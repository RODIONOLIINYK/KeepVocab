import { getStreakSummary } from '../services/studyActivity.js';
import { playInteractionSound } from '../services/interactionSound.js?v=18908';
import { escapeHtml } from '../utils/html.js';
import { dismissComboCelebration } from './ComboCelebration.js?v=18917';

export const streakCelebrationSubtitle = (detail = {}) =>
  detail.freezeProtected ? 'A Streak Freeze covered a missed day. Today’s practice kept your streak going.'
    : Number(detail.streak) <= 1 || !detail.streak ? 'You started a streak. Come back tomorrow to keep it going.'
      : detail.activeDaysLast7 === 7 ? 'You practiced every day this week!'
      : detail.activeDaysLast7 === 5 ? 'You practiced on five of the last seven days!'
      : detail.milestone ? 'You reached a streak milestone.' : 'Your streak is safe for today. See you tomorrow!';

export const renderStreakWeekStrip = (weekWindow = []) => weekWindow.map(d => {
  const wd = escapeHtml(d.weekdayLabel || d.weekdayShort);
  const label = d.isFrozen ? 'Protected by a freeze' : d.isStreakDay ? 'Streak earned' : d.count ? 'Practiced' : 'No practice';
  const icon = d.isFrozen ? 'fa-shield-halved' : d.isStreakDay ? 'fa-check' : d.count ? 'fa-seedling' : '';
  const tip = escapeHtml(`${d.dateKey} · ${label} · ${d.count} exercise${d.count === 1 ? '' : 's'}`);
  return `<div class="streak-day is-${d.status}${d.isToday ? ' is-today' : ''}" role="listitem"${d.isToday ? ' aria-current="date"' : ''} title="${tip}" aria-label="${wd} · ${tip}">
    <small>${d.isToday ? 'Today' : wd}</small><span class="week-mark" aria-hidden="true">${icon ? `<i class="fa-solid ${icon}"></i>` : d.dayNumber}</span></div>`;
}).join('');

export function renderStreakCelebrationMarkup(detail = {}, settings = {}) {
  const streak = Math.max(1, Math.floor(Number(detail.streak) || 1)), prev = Math.max(0, Math.floor(Number(detail.previousStreak ?? streak - 1) || 0));
  const summary = getStreakSummary(settings), banked = Math.max(0, Math.floor(Number(detail.bankedFreezes ?? summary.bankedFreezes) || 0)), roll = prev !== streak;
  const reward = detail.earnedFreeze ? `<p class="streak-reward-pill"><i class="fa-solid fa-shield-halved" aria-hidden="true"></i> +1 Streak Freeze (${banked}/${summary.maxFreezes})</p>` : '';
  return `<div class="streak-celebration-card${detail.milestone ? ' is-milestone' : ''}"><div class="streak-celebration-heading"><span class="streak-celebration-stage" aria-hidden="true"><canvas class="streak-celebration-canvas" width="120" height="120"></canvas><i class="fa-solid ${detail.freezeProtected ? 'fa-shield-halved' : 'fa-fire'}"></i></span><div><h2 id="streak-celebration-title"><span class="sr-only">${streak} day streak!</span><span class="streak-celebration-title" aria-hidden="true"><span class="streak-counter-slot${roll ? '' : ' is-static'}">${roll ? `<span class="streak-counter-prev">${prev}</span>` : ''}<span class="streak-counter-number" data-from="${prev}" data-to="${streak}">${streak}</span></span><span>day streak</span></span></h2><p id="streak-celebration-detail">${escapeHtml(streakCelebrationSubtitle({ ...detail, streak, activeDaysLast7: summary.activeDaysLast7 }))}</p></div></div><div class="streak-week-strip streak-celebration-week" role="list" aria-label="Last 7 days streak progress">${renderStreakWeekStrip(summary.weekWindow)}</div>${reward}<div class="streak-celebration-footer"><button type="button" class="btn-green-solid" id="btn-streak-celebration-continue" autofocus>Continue</button></div></div>`;
}

export function showStreakCelebration(detail = {}, settings = {}, doc = globalThis.document) {
  if (!doc?.body) return null;
  dismissComboCelebration();
  const existing = doc.getElementById('streak-celebration-overlay');
  if (existing) { existing.close(); existing.remove(); }
  const overlay = Object.assign(doc.createElement('dialog'), { id: 'streak-celebration-overlay', className: 'streak-celebration-overlay', innerHTML: renderStreakCelebrationMarkup(detail, settings) });
  overlay.setAttribute('aria-labelledby', 'streak-celebration-title');
  overlay.setAttribute('aria-describedby', 'streak-celebration-detail');
  doc.body.append(overlay);
  const ctx = !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches && overlay.querySelector('canvas')?.getContext('2d');
  if (ctx) {
    ctx.strokeStyle = '#c48845'; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.beginPath();
    for (const [x, y, dx, dy] of [[12, 28, 9, 6], [96, 18, -7, 9], [106, 37, -10, 4]]) { ctx.moveTo(x, y); ctx.lineTo(x + dx, y + dy); }
    ctx.stroke();
  }
  const close = () => { if (overlay.open) overlay.close(); };
  overlay.addEventListener('close', () => {
    overlay.remove();
    doc.querySelector('[data-practice-continue]')?.focus({ preventScroll: true });
  }, { once: true });
  overlay.querySelector('button').addEventListener('click', close);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
  overlay.showModal();
  playInteractionSound('streak');
  return { overlay, close };
}
