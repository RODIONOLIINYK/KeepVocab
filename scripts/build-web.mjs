import { build } from 'esbuild';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MEANING_MODEL_ASSETS } from '../js/ml/meaningConfig.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), out = path.join(root, 'www');
await mkdir(path.join(root, 'js/vendor'), { recursive: true });
await build({ entryPoints: [path.join(root, 'scripts/fsrs-runtime.js')], outfile: path.join(root, 'js/vendor/fsrs.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, legalComments: 'eof' });
await copyFile(path.join(root, 'node_modules/ts-fsrs/LICENSE'), path.join(root, 'js/vendor/TS-FSRS-LICENSE.txt'));
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
await writeFile(path.join(root, 'js/services/version.js'), `// Auto-generated from package.json by scripts/build-web.mjs\nexport const APP_VERSION = '${version}';\n`);
await rm(out, { recursive: true, force: true }); await mkdir(out, { recursive: true });
for (const file of ['index.html', 'quick-add.html', 'manifest.json', 'sw.js']) await cp(path.join(root, file), path.join(out, file));
for (const dir of ['assets', 'css', 'icons', 'js']) await cp(path.join(root, dir), path.join(out, dir), { recursive: true });
const meaningDir = 'models/meaning-minilm-v8';
for (const file of Object.keys(MEANING_MODEL_ASSETS)) { const dest = path.join(out, meaningDir, file); await mkdir(path.dirname(dest), { recursive: true }); await cp(path.join(root, meaningDir, file), dest); }
if (process.env.KEEPVOCAB_MODEL_BASE) { const cfg = path.join(out, 'js/ml/clipConfig.js'); await writeFile(cfg, (await readFile(cfg, 'utf8')).replace(/https:\/\/raw\.githubusercontent\.com\/RODIONOLIINYK\/KeepVocab\/v[\d.]+\/models\/siglip2-compact-v1\//g, process.env.KEEPVOCAB_MODEL_BASE)); }
await import('./build-image-ml.mjs');
const mlBudget = await (await import('./check-ml-budget.mjs')).auditMlAssetBudget(out);
console.log(`Installed ML assets plus all app JS: ${mlBudget.installedBytes} / ${mlBudget.limitBytes} bytes\nKeepVocab web assets copied to ${out}`);
