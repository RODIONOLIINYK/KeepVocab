import { createInferenceTimings, inferenceQueue, sharedInferenceScope } from '../js/services/inferenceRuntime.js';
import { AutoModel, AutoTokenizer, env } from '@huggingface/transformers';
import { MEANING_MAX_TOKENS, MEANING_MODEL_ID, MEANING_MODEL_TAG, MEANING_MODEL_BASE, MEANING_CACHE } from '../js/ml/meaningConfig.js';
import { referenceEmbedding, referenceFeatures, referenceProbability } from '../js/services/meaningText.js';
import { workerModelCache } from '../js/services/modelStorage.js';

const timings = createInferenceTimings('meaning'), channel = typeof self.postMessage === 'function' ? self : sharedInferenceScope(self, 'meaning');
const base = new URL(MEANING_MODEL_BASE), memory = new Map(), originalFetch = env.fetch;
const runtime = { mjs: new URL('./runtime/ort-wasm-simd-threaded.asyncify.mjs', self.location.href).href, wasm: new URL('./runtime/ort-wasm-simd-threaded.asyncify.wasm', self.location.href).href };
const runtimeUrls = new Set(Object.values(runtime));
Object.assign(env, { allowLocalModels: false, allowRemoteModels: true, remoteHost: base.origin, remotePathTemplate: base.pathname.replace(/^\/+|\/+$/g, ''), useBrowserCache: false, useCustomCache: true, customCache: workerModelCache(MEANING_CACHE, timings), useFSCache: false,
  fetch: (input, opts) => { if (runtimeUrls.has(typeof input === 'string' ? input : input?.url)) return originalFetch(input, opts); throw new Error('Download the merge model in Settings first.'); }
});
Object.assign(env.backends.onnx.wasm, { numThreads: 1, proxy: false, wasmPaths: runtime });

let loading;
const initialize = () => loading ||= timings.measure('initialize', async () => {
  const tokenizer = await AutoTokenizer.from_pretrained(MEANING_MODEL_ID), res = await env.customCache.match(new URL('scorer.json', base).href);
  if (!res?.ok) throw new Error('Download the merge model in Settings first.');
  return { tokenizer, scorer: await res.json(), model: await AutoModel.from_pretrained(MEANING_MODEL_ID, { dtype: 'fp16', device: 'wasm' }) };
}).catch(err => { loading = null; throw err; });

async function run({ type, texts, comparisonTexts, pairs }, current) {
  const { tokenizer, model, scorer } = await initialize(); if (!current()) return;
  if (type === 'initialize') return { model: MEANING_MODEL_TAG };
  if (!Array.isArray(texts) || texts.length > 24 || texts.some(t => typeof t !== 'string' || t.length > 4000) || !Array.isArray(comparisonTexts) || comparisonTexts.length !== texts.length || comparisonTexts.some(t => typeof t !== 'string' || t.length > 4000) || !Array.isArray(pairs) || pairs.length > 276 || pairs.some(p => !Array.isArray(p) || p.length !== 2 || p.some(i => !Number.isInteger(i) || i < 0 || i >= texts.length))) throw new Error('Invalid meaning comparison.');
  const missing = [...new Set(texts.filter(t => !memory.has(t)))];
  for (const t of texts) if (memory.has(t)) { const v = memory.get(t); memory.delete(t); memory.set(t, v); }
  for (let start = 0; start < missing.length; start += 8) {
    if (!current()) return;
    const batch = missing.slice(start, start + 8), inputs = tokenizer(batch, { padding: 'max_length', max_length: MEANING_MAX_TOKENS, truncation: true }); let out;
    try {
      out = await timings.measure('meaning-forward', () => model(inputs), { batch: batch.length }); if (!current()) return;
      const hidden = out.last_hidden_state.tolist(), ids = inputs.input_ids.tolist().map(r => r.map(Number)), masks = inputs.attention_mask.tolist().map(r => r.map(Number));
      const special = new Set(tokenizer.all_special_ids.map(Number)), colon = tokenizer.convert_tokens_to_ids(':');
      batch.forEach((t, i) => memory.set(t, referenceEmbedding(hidden[i], ids[i], masks[i], special, colon)));
      while (memory.size > 192) memory.delete(memory.keys().next().value);
    } finally { for (const t of [...Object.values(inputs), ...Object.values(out || {})]) t?.dispose?.(); }
  }
  return { model: MEANING_MODEL_TAG, scores: pairs.map(([a, b]) => referenceProbability(referenceFeatures(memory.get(texts[a]), memory.get(texts[b]), scorer, comparisonTexts[a], comparisonTexts[b]), scorer)) };
}
channel.onmessage = inferenceQueue(channel, run, timings);
