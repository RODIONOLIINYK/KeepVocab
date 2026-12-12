import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arch } from 'builder-util';
import assertMacArchitecture from '../scripts/assert-mac-architecture.cjs';
import { auditMlAssetBudget } from '../scripts/check-ml-budget.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(resolve(ROOT, rel), 'utf8');
const mustMatch = (text, patterns) => { for (const re of patterns) assert.match(text, re); };
const mustNotMatch = (text, patterns) => { for (const re of patterns) assert.doesNotMatch(text, re); };

test('PWA manifest, offline package, Sprig artwork, and all module imports resolve cleanly', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.deepEqual([manifest.display, manifest.id, manifest.start_url, manifest.scope, manifest.theme_color], ['standalone', '/', '/', '/', '#ffffff']);
  assert.ok(manifest.icons.length > 0);
  for (const icon of manifest.icons) assert.equal(existsSync(resolve(ROOT, icon.src)), true, `Missing install icon: ${icon.src}`);

  const html = read('index.html'), sw = read('sw.js');
  const headerLogo = html.match(/brand-icon-box[\s\S]*?<img src="([^"]+)"/)?.[1];
  assert.equal(headerLogo, 'icons/keepvocab-mark-v2-192.png');
  assert.ok(manifest.icons.some(icon => icon.src === headerLogo));

  const precached = new Set([...sw.matchAll(/'\.\/([^']+)'/g)].map(m => m[1]));
  mustMatch(sw, [/caches\.match\(event\.request, \{ ignoreSearch: true \}\)/, /new Request\(url, \{ cache: 'reload' \}\)/, /fetch\(event\.request, \{ cache: 'no-store' \}\)/]);
  assert.equal([...precached].some(u => /\?v=\d+/.test(u)), false);
  for (const req of ['js/services/imagePolicy.js', 'js/services/inferenceRuntime.js', 'js/services/imagePixels.js', 'js/utils/animatedLayout.js']) assert.equal(precached.has(req), true);
  assert.ok(precached.size <= 142, `Offline install should stay compact; found ${precached.size} requests.`);

  for (const assetPath of [...precached].map(u => u.split(/[?#]/)[0]).filter(Boolean)) {
    if (/^js\/ml\/(?:clipWorker|meaningWorker)\.bundle\.js$/.test(assetPath) || assetPath.startsWith('js/ml/runtime/')) {
      assert.ok(existsSync(resolve(ROOT, 'scripts/build-image-ml.mjs')));
      assert.match(read('scripts/build-web.mjs'), /build-image-ml/);
      continue;
    }
    assert.equal(existsSync(resolve(ROOT, assetPath)), true, `Missing offline asset: ${assetPath}`);
  }
  for (const file of ['keepvocab-sprig-thinking.webp', 'keepvocab-sprig-celebrate.webp', 'keepvocab-sprig-reminder.webp', 'keepvocab-sprout-mascot.webp']) {
    assert.match(html, new RegExp(`rel="preload"[^>]+${file}`));
    assert.match(sw, new RegExp(`assets/${file}`));
    assert.ok(statSync(resolve(ROOT, 'assets', file)).size < 100_000, `${file} should remain under 100 KB`);
  }
  for (const m of html.matchAll(/(?:src|href)=["']([^"']+\?v=\d+)["']/g)) assert.equal(precached.has(m[1].split(/[?#]/)[0]), true, m[1]);
  for (const rel of new Set([...precached].map(u => u.split(/[?#]/)[0]).filter(p => p.endsWith('.js')))) {
    if (/^js\/ml\/(?:clipWorker|meaningWorker)\.bundle\.js$/.test(rel)) continue;
    for (const m of read(rel).matchAll(/from\s+['"](\.{1,2}\/[^'"]+\?v=\d+)['"]/g)) {
      assert.equal(precached.has(new URL(m[1], `https://keepvocab.local/${rel}`).pathname.slice(1)), true, m[1]);
    }
  }
  const queue = ['js/app.js'], visited = new Set();
  while (queue.length) {
    const rel = queue.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = resolve(ROOT, rel);
    assert.equal(existsSync(abs), true, `Missing module: ${rel}`);
    for (const m of readFileSync(abs, 'utf8').matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const impAbs = resolve(dirname(abs), m[1].split(/[?#]/)[0]);
      assert.equal(existsSync(impAbs), true, `Missing import ${m[1]} from ${rel}`);
      queue.push(impAbs.slice(ROOT.length + 1));
    }
  }
});

test('macOS packaging stays Apple Silicon only, sandboxed, menu-bar wired, and rejects non-arm64 overrides', () => {
  const pkg = JSON.parse(read('package.json')), desktop = read('desktop/main.cjs');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.match(read('js/services/version.js'), new RegExp(`APP_VERSION = '${pkg.version.replaceAll('.', '\\.')}';`));
  mustMatch(pkg.scripts.start, [/http\.server 8085/, /--bind 127\.0\.0\.1/]);
  assert.deepEqual([
    pkg.main, pkg.build.mac.target.find(t => t.target === 'dmg').arch, pkg.build.mac.target.find(t => t.target === 'zip').arch,
    pkg.build.mac.artifactName, pkg.build.mac.electronLanguages, pkg.build.mac.identity, pkg.scripts['mac:build:universal'], pkg.build.beforePack
  ], ['desktop/main.cjs', ['arm64'], ['arm64'], 'KeepVocab-${version}-macOS-${arch}.${ext}', ['en', 'en_GB', 'uk'], null, undefined, 'scripts/assert-mac-architecture.cjs']);
  assert.ok(pkg.dependencies['electron-updater']);
  mustMatch(pkg.scripts['mac:build'], [/build:web/, /--arm64/, /--publish never/]);
  assert.doesNotMatch(pkg.scripts['mac:build'], /--(?:x64|universal)/);

  mustMatch(desktop, [
    /const APP_HOST = '127\.0\.0\.1'/, /const APP_PORT = 8085/, /protocol\.handle\('http'/, /contextIsolation: true/, /nodeIntegration: false/,
    /preload: path\.join\(__dirname, 'preload\.cjs'\)/, /sandbox: true/, /systemPreferences\.askForMediaAccess\('microphone'\)/,
    /keepvocab:request-microphone-access/, /new Tray\(icon\)/, /keepvocab-menubarTemplate\.png/,
    /process\.platform === 'darwin'\s*\? 'keepvocab-menubarTemplate\.png'\s*:\s*'keepvocab-mark-v2-192\.png'/,
    /if \(icon\.isEmpty\(\)\) throw new Error/, /menuBarTray\.on\('click', \(_event, bounds\) => showQuickAddWindow\(bounds\)\)/, /quick-add\.html/,
    /setVisibleOnAllWorkspaces\(true, \{ visibleOnFullScreen: true, skipTransformProcessType: true \}\)/, /app\.dock\?\.show\?\.\(\)/,
    /mainWindow\.on\('close', event => \{\s*if \(process\.platform !== 'darwin' \|\| isQuitting\) return;\s*event\.preventDefault\(\);/,
    /app\.on\('activate', \(\) => \{\s*showMainWindow\(\);/, /app\.on\('second-instance', \(\) => \{\s*showMainWindow\(\);/
  ]);
  assert.equal((desktop.match(/preload:\s*path\.join\(__dirname,\s*'preload\.cjs'\)/g) || []).length, 2);
  mustNotMatch(desktop, [/createServer|\.listen\(/, /webSecurity:\s*false/, /menuBarTray\.setContextMenu/, /configureReminders|schedule-reminders|new Notification/]);
  assert.match(read('desktop/preload.cjs'), /requestMicrophoneAccess/);
  assert.match(read('scripts/build-web.mjs'), /quick-add\.html/);
  assert.doesNotMatch(read('icons/keepvocab-menubar-template.svg'), /<rect|#[0-9a-f]{6}[^>]*fill=/i);
  assert.deepEqual([existsSync(resolve(ROOT, 'icons/keepvocab-menubarTemplate.png')), existsSync(resolve(ROOT, 'icons/keepvocab-menubarTemplate@2x.png'))], [true, true]);

  for (const electronPlatformName of ['darwin', 'mas']) {
    assert.doesNotThrow(() => assertMacArchitecture({ electronPlatformName, arch: Arch.arm64 }));
    for (const arch of [Arch.x64, Arch.universal, Arch.ia32, Arch.armv7l]) assert.throws(() => assertMacArchitecture({ electronPlatformName, arch }), /Apple Silicon \(arm64\) only/);
  }
});

test('Android manifest, native plugins, notifications, and white top chrome are configured consistently', () => {
  mustMatch(read('android/app/src/main/AndroidManifest.xml'), [/android\.permission\.RECORD_AUDIO/, /android\.permission\.MODIFY_AUDIO_SETTINGS/]);
  assert.match(read('android/app/build.gradle'), /play-services-auth:21\.6\.0/);
  mustMatch(read('android/app/src/main/java/com/keepvocab/app/MainActivity.java'), [/registerPlugin\(DriveAuthPlugin\.class\)/, /registerPlugin\(NativeSpeechPlugin\.class\)/]);
  mustMatch(read('android/app/src/main/java/com/keepvocab/app/NativeSpeechPlugin.java'), [/TextToSpeech/, /TextToSpeech\.QUEUE_FLUSH/]);
  const plugin = read('android/app/src/main/java/com/keepvocab/app/DriveAuthPlugin.java');
  mustMatch(plugin, [/auth\/drive\.file/, /Identity\.getAuthorizationClient/, /23308644025-i69m4ncivbe9jvf3pa1kepj8fb8ruh4g\.apps\.googleusercontent\.com/]);
  assert.doesNotMatch(plugin, /resultCode != Activity\.RESULT_OK \|\| data == null/);
  assert.ok(plugin.indexOf('if (data == null)') < plugin.indexOf('getAuthorizationResultFromIntent(data)'));
  mustMatch(read('android/app/src/main/res/values/styles.xml'), [/android:statusBarColor">#FFFFFF/, /android:windowLightStatusBar">true/]);
  assert.match(read('capacitor.config.json'), /"smallIcon": "ic_stat_keepvocab"/);
  assert.match(read('android/app/src/main/res/drawable/ic_stat_keepvocab.xml'), /android:fillColor="#FFFFFFFF"/);
  const reminder = read('js/services/reminderService.js');
  mustMatch(reminder, [/STREAK_REMINDER_ID = 73002/, /status: 'android-only'/]);
  mustNotMatch(reminder, [/Notification\.requestPermission|scheduleWebTimer/, /keepVocabDesktop/]);
});

test('installed ML size guard includes bundled files and rejects a budget overrun', async t => {
  const temp = await mkdtemp(join(os.tmpdir(), 'keepvocab-budget-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await mkdir(join(temp, 'js'));
  await writeFile(join(temp, 'js', 'adapter.js'), 'x'.repeat(100));
  const report = await auditMlAssetBudget(temp);
  assert.ok(report.bundledJsBytes === 100 && report.modelCacheBytes > 270_000_000);
  await assert.rejects(auditMlAssetBudget(temp, { limitBytes: report.installedBytes - 1 }), /budget exceeded/);
});
