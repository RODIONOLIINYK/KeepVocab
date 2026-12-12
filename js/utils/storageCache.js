export function readObjectCache(storage, key) {
  try { const v = JSON.parse(storage?.getItem(key) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  catch { return {}; }
}

export const cacheEntryIsFresh = (entry, ttlMs, now = Date.now()) => Boolean(entry?.data && Number(entry.cachedAt) > 0 && now - Number(entry.cachedAt) < ttlMs);

export function writeRecentObjectCache(storage, key, cache, limit = 100) {
  if (!storage) return false;
  const recent = Object.entries(cache || {}).sort(([, a], [, b]) => Number(b?.cachedAt || 0) - Number(a?.cachedAt || 0)).slice(0, Math.max(1, Number(limit) || 100));
  try { storage.setItem(key, JSON.stringify(Object.fromEntries(recent))); return true; } catch { return false; }
}
