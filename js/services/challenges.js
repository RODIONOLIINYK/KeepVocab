import { localDateKey } from '../utils/dates.js';

// Each device owns its counters. Replaying the same backup cannot award extra credit.
export function mergeChallenges(...sources) {
  const devices = new Map();
  for (const source of sources) {
    for (const [id, days] of Object.entries(source || {})) {
      if (!devices.has(id)) devices.set(id, {});
      const target = devices.get(id);
      for (const [key, progress] of Object.entries(days || {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
        const correct = Math.min(2, Math.max(target[key]?.correct || 0, Math.floor(Number(progress?.correct) || 0)));
        if (correct) target[key] = { correct, recalled: target[key]?.recalled || progress?.recalled === true };
      }
    }
  }
  return Object.fromEntries([...devices].map(([id, days]) => [id,
    Object.fromEntries(Object.entries(days).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14))
  ]));
}

export function creditChallenge(history, device, result) {
  if (!result.correct) return history;
  const key = localDateKey(result.occurredAt || new Date());
  const previous = history?.[device]?.[key];
  const recalled = result.producedUnaided && !result.hintsUsed && ['free-recall', 'listening-recall'].includes(result.recallType);
  return mergeChallenges(history, { [device]: { [key]: { correct: (previous?.correct || 0) + 1, recalled } } });
}

export function dailyChallenge(settings, now = new Date()) {
  const byDevice = Object.values(settings.learningStats?.challengeByDevice || {});
  const today = localDateKey(now);
  const progress = key => {
    const answered = Math.min(3, Number(settings.reviewActivity?.[key]) || 0);
    const correct = Math.min(2, byDevice.reduce((total, days) => total + (days[key]?.correct || 0), 0));
    const recalled = byDevice.some(days => days[key]?.recalled) ? 1 : 0;
    return { answered, correct, recalled, remaining: Math.max(3 - answered, 2 - correct, 1 - recalled) };
  };
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  let days = 0;
  for (; localDateKey(start) <= today; start.setDate(start.getDate() + 1)) {
    if (!progress(localDateKey(start)).remaining) days++;
  }
  const badge = days === 7 ? 'Gold' : days >= 5 ? 'Silver' : days >= 3 ? 'Bronze' : '';
  const next = days < 3 ? 'Bronze at 3 days' : days < 5 ? 'Silver at 5 days' : days < 7 ? 'Gold at 7 days' : 'Perfect week';
  return { ...progress(today), days, badge, next };
}
