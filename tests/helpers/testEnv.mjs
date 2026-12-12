const cleanups = new WeakMap();

export function withGlobals(t, patch) {
  const saved = Object.entries(patch).map(([k, v]) => {
    const had = Object.prototype.hasOwnProperty.call(globalThis, k);
    const prev = globalThis[k];
    if (v === undefined) delete globalThis[k];
    else globalThis[k] = v;
    return [k, had, prev];
  });
  // Multiple patches in one test must unwind in reverse order.
  if (!cleanups.has(t)) {
    cleanups.set(t, []);
    t.after(() => {
      for (const restore of cleanups.get(t).reverse()) restore();
      cleanups.delete(t);
    });
  }
  cleanups.get(t).push(() => {
    for (const [k, had, prev] of saved) {
      if (had) globalThis[k] = prev;
      else delete globalThis[k];
    }
  });
}

export function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

export function jsonResponse(body, status = 200, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => h.get(String(k).toLowerCase()) ?? null },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

export function geminiResponse(payload, status = 200, extra = {}) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return jsonResponse({ candidates: [{ content: { parts: [{ text }] }, ...extra }] }, status);
}

export const mockFetch = (t, handler) => withGlobals(t, { fetch: handler });

export function makeWord(overrides = {}) {
  return {
    id: 'w-1',
    word: 'resilient',
    partOfSpeech: 'adjective',
    definition: 'Able to recover quickly from difficulties.',
    translation: '',
    examples: ['The resilient team adapted quickly.'],
    courseId: 'english',
    ...overrides,
  };
}
