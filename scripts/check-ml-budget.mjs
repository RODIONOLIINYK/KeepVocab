import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIP_MODEL_FILES, COMPACT_MODEL_ASSETS, ML_ASSET_BYTE_LIMIT } from '../js/ml/clipConfig.js';
import { MEANING_MODEL_ASSETS } from '../js/ml/meaningConfig.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function directoryBytes(dir) {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`ML size audit refuses symlink: ${full}`);
    total += e.isDirectory() ? await directoryBytes(full) : (await stat(full)).size;
  }
  return total;
}
export async function auditMlAssetBudget(outputDir = path.join(root, 'www'), { limitBytes = ML_ASSET_BYTE_LIMIT } = {}) {
  let modelCacheBytes = Object.values(MEANING_MODEL_ASSETS).reduce((s, a) => s + a.bytes, 0);
  for (const f of CLIP_MODEL_FILES) modelCacheBytes += COMPACT_MODEL_ASSETS[f]?.bytes ?? (await stat(path.join(root, 'models/siglip2-compact-v1', f))).size;
  const bundledJsBytes = await directoryBytes(path.join(outputDir, 'js')), installedBytes = modelCacheBytes + bundledJsBytes;
  const report = { limitBytes, modelCacheBytes, bundledJsBytes, installedBytes, headroomBytes: limitBytes - installedBytes };
  if (installedBytes > limitBytes) throw new Error(`Installed ML budget exceeded: ${JSON.stringify(report)}`);
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await auditMlAssetBudget(process.argv[2]), null, 2));
