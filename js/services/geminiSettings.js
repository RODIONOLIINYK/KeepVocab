import { readObjectCache, writeRecentObjectCache } from '../utils/storageCache.js?v=18908';

export const GEMINI_KEY_STORAGE = 'keepvocab_gemini_live_key_v1', GEMINI_SETTINGS_STORAGE = 'keepvocab_google_ai_settings_v1';
export const DEFAULT_GEMINI_TEXT_MODEL = 'gemini-3.1-flash-lite', DEFAULT_GEMINI_LIVE_MODEL = 'gemini-3.1-flash-live-preview';

const inFlightRequests = new Map(), requestFunctionIds = new WeakMap();
let nextRequestFunctionId = 1;

export class GeminiRequestError extends Error {
  constructor(message, status = 0, cause) { super(message, { cause }); this.name = 'GeminiRequestError'; this.status = Number(status) || 0; }
}
export const isBlockingGeminiError = error => [400, 401, 403, 429].includes(Number(error?.status));
export const isRetryableGeminiError = error => {
  const s = Number(error?.status || 0);
  return s ? s === 408 || s === 429 || s >= 500 : error?.name === 'AbortError' || error?.name === 'TimeoutError' || error instanceof TypeError;
};

const parseJson = (raw, fb) => { try { return JSON.parse(raw) || fb; } catch { return fb; } };
const normalizeModels = (src = {}, fb = {}, defAt = null) => ({
  textModel: String(src.textModel || fb.textModel || DEFAULT_GEMINI_TEXT_MODEL).trim(),
  liveModel: String(src.liveModel || fb.liveModel || DEFAULT_GEMINI_LIVE_MODEL).trim(),
  updatedAt: src.updatedAt || defAt
});
const emitChange = () => { if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') globalThis.dispatchEvent(new CustomEvent('keepvocab:data-changed', { detail: { kind: 'ai-settings' } })); };

export function getGeminiSettings(storage = globalThis.localStorage) {
  const saved = storage ? parseJson(storage.getItem(GEMINI_SETTINGS_STORAGE), {}) : {}, apiKey = String(storage?.getItem(GEMINI_KEY_STORAGE) || '').trim();
  return { apiKey, ...normalizeModels(saved), enabled: Boolean(apiKey) };
}
export function resolveGeminiSettings(options = {}) {
  const settings = { ...getGeminiSettings(options.storage), ...(options.settings || {}) };
  return { ...settings, enabled: Boolean(String(settings.apiKey || '').trim()) && options.settings?.enabled !== false };
}
export function saveGeminiSettings(input, storage = globalThis.localStorage, options = {}) {
  if (!storage) throw new Error('Device storage is unavailable.');
  const current = getGeminiSettings(storage), apiKey = String(input.apiKey ?? current.apiKey).trim();
  if (apiKey && apiKey.length < 20) throw new Error('That Google AI Studio key looks incomplete.');
  if (apiKey) storage.setItem(GEMINI_KEY_STORAGE, apiKey); else storage.removeItem(GEMINI_KEY_STORAGE);
  storage.setItem(GEMINI_SETTINGS_STORAGE, JSON.stringify(normalizeModels(input, current, new Date().toISOString())));
  if (!options.silent) emitChange();
  return getGeminiSettings(storage);
}
export function clearGeminiSettings(storage = globalThis.localStorage, options = {}) {
  storage?.removeItem(GEMINI_KEY_STORAGE);
  storage?.setItem(GEMINI_SETTINGS_STORAGE, JSON.stringify(normalizeModels({}, {}, new Date().toISOString())));
  if (!options.silent) emitChange();
}

export const sanitizeGeminiBackupRecord = s => (s && typeof s === 'object' ? normalizeModels(s, {}, new Date(0).toISOString()) : null);
export const getGeminiBackupRecord = (storage = globalThis.localStorage) => (!storage?.getItem(GEMINI_SETTINGS_STORAGE) && !storage?.getItem(GEMINI_KEY_STORAGE)) ? null : sanitizeGeminiBackupRecord(getGeminiSettings(storage));
export const restoreGeminiBackupRecord = (record, storage = globalThis.localStorage) => (record && typeof record === 'object' ? saveGeminiSettings(sanitizeGeminiBackupRecord(record), storage, { silent: true }) : getGeminiSettings(storage));

export function defaultGeminiThinkingConfig(model, isAudio = false) {
  if (isAudio) return null;
  const name = String(model || '');
  if (/^(?:gemini-3\.1-flash-lite|gemini-3-flash-preview)$/.test(name)) return { thinkingLevel: 'minimal' };
  if (/^gemini-3(?:[.-]|$)/.test(name) && !/(?:image|live)/.test(name)) return { thinkingLevel: 'low' };
  return /^gemini-2\.5-(?:pro|flash)/.test(name) ? { thinkingBudget: 512 } : null;
}

export async function generateGeminiParts(parts, options = {}) {
  const settings = { ...getGeminiSettings(options.storage), ...(options.settings || {}) };
  if (options.settings?.enabled === false) throw new Error('AI is disabled in Settings.');
  if (!settings.apiKey) throw new Error('Add a Google AI Studio key in Settings to use AI feedback.');
  const model = options.model || settings.textModel, fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new Error('Network requests are unavailable on this device.');
  const isAudio = Array.isArray(options.responseModalities) && options.responseModalities.includes('AUDIO');
  const maxTokens = Number(options.maxOutputTokens), thinkingConfig = defaultGeminiThinkingConfig(model, isAudio);
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: Array.isArray(parts) ? parts : [{ text: String(parts || '') }] }],
    generationConfig: {
      ...(thinkingConfig ? { thinkingConfig } : {}), ...(options.generationConfig || {}), ...(options.json ? { responseMimeType: 'application/json' } : {}),
      ...(options.responseModalities ? { responseModalities: options.responseModalities } : {}),
      ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxOutputTokens: maxTokens } : isAudio ? {} : { maxOutputTokens: 800 })
    }
  });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.apiKey)}`, timeoutMs = options.timeoutMs || 20_000;
  const fnId = !options.fetchImpl ? 'default' : (requestFunctionIds.get(fetchImpl) || requestFunctionIds.set(fetchImpl, nextRequestFunctionId++).get(fetchImpl));
  const key = `${fnId}|${url}|${timeoutMs}|${options.returnParts ? 'parts' : options.json ? 'json' : 'text'}|${body}`;
  const execute = async () => {
    let response;
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body });
    } catch (error) { throw error instanceof Error ? error : new GeminiRequestError('Gemini request failed.', 0, error); }
    if (!response.ok) {
      let detail = ''; try { detail = (await response.json())?.error?.message || ''; } catch {}
      throw new GeminiRequestError(`Gemini request failed (${response.status}).${detail ? ` ${detail}` : ''}`, response.status);
    }
    const payload = await response.json(), candidate = payload?.candidates?.[0], responseParts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    if (options.json && candidate?.finishReason === 'MAX_TOKENS') throw Object.assign(new GeminiRequestError('Gemini reached its response limit before completing its response. Try again.'), { code: 'MAX_TOKENS' });
    if (options.returnParts) return responseParts;
    const text = responseParts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('').trim();
    if (!text) {
      const blocked = payload?.promptFeedback?.blockReason || (candidate?.finishReason && candidate?.finishReason !== 'STOP' ? candidate.finishReason : '');
      throw new Error(blocked ? `Gemini could not return this response (${blocked}). Try another term or enter its meaning manually.` : 'Gemini returned no usable response.');
    }
    if (!options.json) return text;
    const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    try { return JSON.parse(fenced ? fenced[1] : text); } catch { throw new Error('Gemini returned an invalid structured response.'); }
  };
  if (options.dedupe === false || options.entryCacheStorage) return execute();
  if (inFlightRequests.has(key)) return inFlightRequests.get(key);
  const pending = execute().finally(() => { if (inFlightRequests.get(key) === pending) inFlightRequests.delete(key); });
  inFlightRequests.set(key, pending);
  return pending;
}

export const generateGeminiContent = (prompt, options = {}) => generateGeminiParts([{ text: String(prompt) }], options);
export const testGeminiSettings = async (settings, options = {}) => /keepvocab ready/i.test(await generateGeminiContent('Reply with exactly: KeepVocab ready', { ...options, settings, maxOutputTokens: 20 }));

export function finalizeExerciseSet(items, words) {
  const unique = [...new Map(items.map(i => [i.wordId, i])).values()];
  return { kind: unique.some(i => i.source === 'saved-example') ? (unique.every(i => i.source === 'saved-example') ? 'local' : 'mixed') : 'ai', items: unique, skippedWordIds: (words || []).map(w => String(w.id)).filter(id => !unique.some(i => i.wordId === id)) };
}

export async function generateCachedExerciseSet(words, config, options = {}) {
  const { cacheStorageKey, cacheKey, minItems = 1, tooFewError, insufficientError, buildPrompt, sanitizeItem, localItems, firstPassTokens, repairTokens } = config;
  const selected = (words || []).filter(w => w?.id && w?.word && w?.definition);
  if (selected.length < minItems) throw new Error(tooFewError);
  const storage = options.storage || globalThis.localStorage, key = cacheKey(selected, storage);
  const sanitize = (res, list) => { const byId = new Map(list.map(w => [String(w.id), w])); return finalizeExerciseSet((Array.isArray(res?.items) ? res.items : []).map(i => { const w = byId.get(String(i?.wordId || '')); return w ? sanitizeItem(i, w) : null; }).filter(Boolean), list); };
  const cached = !options.force && readObjectCache(storage, cacheStorageKey)[key];
  if (cached) { try { const clean = sanitize(cached?.data ?? cached, selected); if (clean.items.length >= minItems) return clean; } catch {} }
  const generate = options.generate || generateGeminiContent;
  let items = sanitize(await generate(buildPrompt(selected, { storage }), { json: true, maxOutputTokens: firstPassTokens(selected.length), storage }), selected).items;
  const missing = selected.filter(w => !items.some(i => i.wordId === String(w.id)));
  if (missing.length) {
    try {
      const retry = await generate(`${buildPrompt(missing, { storage })}\nThis is a repair request. Return only the ${missing.length} missing item${missing.length === 1 ? '' : 's'}, with every supplied wordId exactly.`, { json: true, maxOutputTokens: repairTokens(missing.length), storage });
      items = [...items, ...sanitize(retry, missing).items.filter(i => !items.some(e => e.wordId === i.wordId))];
    } catch {}
  }
  items = [...items, ...localItems(selected).filter(i => !items.some(e => e.wordId === i.wordId))];
  if (items.length < minItems) throw new Error(insufficientError);
  const clean = finalizeExerciseSet(items, selected);
  if (storage) { const cache = readObjectCache(storage, cacheStorageKey); cache[key] = { cachedAt: Date.now(), data: clean }; writeRecentObjectCache(storage, cacheStorageKey, cache, 12); }
  return clean;
}
