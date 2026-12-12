export const MEANING_MODEL_ID = 'minilm-l6-v8-prefix-idf-bs16-minmax';
export const MEANING_MODEL_SHA256 = 'd12329b7d96a53a58d9ff33875668f8955f45272e8f4adec2995dc1fdac616ac';
export const MEANING_SCORER_SHA256 = 'e5bdc1be37aa2576f363a93ede72cdb85777bd6c3f7679125bd90daf5da90418';
export const MEANING_MODEL_TAG = `${MEANING_MODEL_ID}:${MEANING_MODEL_SHA256}:${MEANING_SCORER_SHA256}:fp16`;
export const MEANING_MERGE_THRESHOLD = 0.42793698608875275;
export const MEANING_REVIEW_THRESHOLD = MEANING_MERGE_THRESHOLD;
export const MEANING_MAX_TOKENS = 96;
export const MEANING_MODEL_BASE = new URL('../../models/meaning-minilm-v8/', import.meta.url).href;
export const MEANING_CACHE = `keepvocab-meaning-model-v8-minmax-${MEANING_SCORER_SHA256.slice(0, 12)}`;
export const MEANING_MODEL_ASSETS = {
  'config.json': { bytes: 745, sha256: '0514187a557adadc96dff4ec2288b2149395effaf50d70465b80a0b7d6d50662' },
  'tokenizer.json': { bytes: 711659, sha256: 'c3bbeac7c7669ec478d44bac871031a47b39935533558d252d5b7699e7d4d457' },
  'tokenizer_config.json': { bytes: 401, sha256: 'a5aeb4772b49c0eea1e6afd09ac4c5dc20807d7a953e3c0e218ccfe85589ee62' },
  'scorer.json': { bytes: 248319, sha256: 'e5bdc1be37aa2576f363a93ede72cdb85777bd6c3f7679125bd90daf5da90418' },
  'LICENSE.txt': { bytes: 11358, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' },
  'onnx/model_fp16.onnx': { bytes: 45279365, sha256: 'd12329b7d96a53a58d9ff33875668f8955f45272e8f4adec2995dc1fdac616ac' },
  'NOTICE.txt': { bytes: 292, sha256: '84be916307307ab984f2bc8271ff98cfa03f342bbbce9ac73d470c824de13fd9' }
};
