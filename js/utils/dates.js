export const DAILY_EVALUATION_HOUR = 8;
const studyHour = v => { const n = v == null || v === '' ? NaN : Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(23, Math.floor(n))) : DAILY_EVALUATION_HOUR; };

export function localDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getStudyDayStart(now = new Date(), evaluationHour = DAILY_EVALUATION_HOUR) {
  const cur = now instanceof Date ? new Date(now) : new Date(now), hour = studyHour(evaluationHour), start = new Date(cur);
  start.setHours(hour, 0, 0, 0);
  if (cur < start) { start.setDate(start.getDate() - 1); start.setHours(hour, 0, 0, 0); }
  return start;
}

export function getNextStudyDayStart(now = new Date(), evaluationHour = DAILY_EVALUATION_HOUR) {
  const next = getStudyDayStart(now, evaluationHour);
  next.setDate(next.getDate() + 1); next.setHours(studyHour(evaluationHour), 0, 0, 0);
  return next;
}

export const studyDayKey = (now = new Date(), evaluationHour = DAILY_EVALUATION_HOUR) => localDateKey(getStudyDayStart(now, evaluationHour));
