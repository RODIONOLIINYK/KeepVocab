import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { downloadVerifiedUpdate } from '../desktop/updateDownload.cjs';
import { verifyBundle } from '../desktop/macUpdate.cjs';
import { releaseUpdateState, selectRelease } from '../js/services/appUpdates.js';

const exec = promisify(execFile);
const helper = fileURLToPath(new URL('../desktop/replaceApp.sh', import.meta.url));
const bytes = Buffer.from('verified application bytes');
const update = { url: 'https://example.test/app.dmg', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const macAsset = (ver, arch) => ({ name: `KeepVocab-${ver}-macOS-${arch}.dmg`, browser_download_url: `https://github.com/RODIONOLIINYK/KeepVocab/releases/download/v${ver}/KeepVocab-${ver}-macOS-${arch}.dmg`, size: 100, digest: `sha256:${'a'.repeat(64)}` });
const workspace = async t => { const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'keepvocab-update-test-'))); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test('release selection prefers native arm64/x64, retains universal compatibility, and enforces digests', () => {
  const apkOnly = { tag_name: 'v1.8.6', assets: [{ name: 'KeepVocab-1.8.6-Android-debug.apk' }] };
  for (const arch of ['arm64', 'x64', undefined]) {
    const r = releaseUpdateState(apkOnly, 'darwin', '1.8.2', arch);
    assert.deepEqual([r.status, r.latestVersion, r.update], ['unavailable', '1.8.6', null]);
    assert.match(r.message, /newer than your installed 1.8.2/);
  }
  assert.deepEqual([releaseUpdateState(apkOnly, 'darwin', '1.8.6', 'arm64').status, releaseUpdateState(apkOnly, 'darwin', '1.9.0', 'arm64').status], ['current', 'current']);
  assert.throws(() => releaseUpdateState({}, 'darwin', '1.8.2', 'arm64'), /invalid version/);

  const arm186 = macAsset('1.8.6', 'arm64'), rel186 = { tag_name: 'v1.8.6', assets: [arm186] };
  assert.deepEqual([
    releaseUpdateState(rel186, 'darwin', '1.8.2', 'arm64').status,
    releaseUpdateState({ ...rel186, assets: [{ ...arm186, digest: null }] }, 'darwin', '1.8.2', 'arm64').status,
    releaseUpdateState(rel186, 'darwin', '1.8.2', 'x64').status
  ], ['available', 'unavailable', 'unavailable']);

  const [universal, arm64, x64] = ['universal', 'arm64', 'x64'].map(a => macAsset('1.9.0', a));
  const rel190 = { tag_name: 'v1.9.0', assets: [universal, x64, arm64] };
  assert.deepEqual([
    selectRelease(rel190, 'darwin', '1.8.3', 'arm64').name, selectRelease(rel190, 'darwin', '1.8.3', 'x64').name,
    selectRelease(rel190, 'darwin', '1.8.3').name, selectRelease({ ...rel190, assets: [universal] }, 'darwin', '1.8.3', 'arm64').name,
    selectRelease({ ...rel190, assets: [x64] }, 'darwin', '1.8.3', 'arm64'), selectRelease({ ...rel190, assets: [arm64] }, 'darwin', '1.8.3', 'x64'),
    selectRelease({ ...rel190, assets: [{ ...arm64, digest: null }, universal] }, 'darwin', '1.8.3', 'arm64').name
  ], [arm64.name, x64.name, universal.name, universal.name, null, null, universal.name]);
});

test('verified downloads retry, reuse cached files, reject bad digests/sizes, and abort stalls', async t => {
  const dir = await workspace(t), file = path.join(dir, 'update.dmg'), progress = [];
  let calls = 0;
  const fetchImpl = async () => (++calls === 1 ? Promise.reject(new Error('connection lost')) : new Response(bytes));
  await downloadVerifiedUpdate(update, file, fetchImpl, item => progress.push(item));
  assert.deepEqual([calls, await readFile(file), progress.some(i => i.status === 'retrying'), progress.at(-1).received], [2, bytes, true, bytes.length]);
  await downloadVerifiedUpdate(update, file, fetchImpl);
  assert.equal(calls, 2);
  await assert.rejects(access(`${file}.part`));

  for (const data of [Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1)]) {
    const invalid = path.join(dir, 'invalid.dmg');
    await assert.rejects(downloadVerifiedUpdate(update, invalid, async () => new Response(data)), /verification|size/);
    await assert.rejects(access(invalid));
    await assert.rejects(access(`${invalid}.part`));
  }
  const stalled = path.join(dir, 'stalled.dmg');
  await assert.rejects(downloadVerifiedUpdate(update, stalled, async (_u, { signal }) => new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('stalled')), { once: true })), () => {}, { stallMs: 10, retries: 0 }), /interrupted/);
  await assert.rejects(access(`${stalled}.part`));
});

test('app replacement preserves learning data & model cache, rolls back on failure, and verifies bundle identity', async t => {
  if (process.platform !== 'win32') {
    for (const success of [true, false]) {
      const dir = await workspace(t), target = path.join(dir, "Keep Vocab's $(literal).app"), staged = path.join(dir, 'next.app'), backup = path.join(dir, 'previous.app');
      await mkdir(path.join(target, 'Contents/Resources/model-cache'), { recursive: true });
      await mkdir(path.join(staged, 'Contents/Resources'), { recursive: true });
      await Promise.all([
        writeFile(path.join(target, 'version'), 'old'), writeFile(path.join(staged, 'version'), 'new'),
        writeFile(path.join(target, 'Contents/Resources/model-cache/weights'), 'downloaded model'), writeFile(path.join(dir, 'learning-data'), 'saved progress')
      ]);
      const run = () => exec('/bin/sh', [helper, String(spawnSync('/usr/bin/true').pid), target, staged, backup, success ? '/usr/bin/true' : '/usr/bin/false']);
      if (success) await run(); else await assert.rejects(run());
      assert.deepEqual([await readFile(path.join(target, 'version'), 'utf8'), await readFile(path.join(dir, 'learning-data'), 'utf8'), await readFile(path.join(target, 'Contents/Resources/model-cache/weights'), 'utf8')],
        [success ? 'new' : 'old', 'saved progress', 'downloaded model']);
      if (success) {
        assert.equal(await readFile(path.join(backup, 'version'), 'utf8'), 'old');
        await assert.rejects(access(path.join(backup, 'Contents/Resources/model-cache')));
      }
    }
  }
  if (process.platform === 'darwin') {
    const bundle = path.join(await workspace(t), 'KeepVocab.app');
    await mkdir(path.join(bundle, 'Contents/MacOS'), { recursive: true });
    await writeFile(path.join(bundle, 'Contents/MacOS/KeepVocab'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const writePlist = (id, ver) => writeFile(path.join(bundle, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleShortVersionString</key><string>${ver}</string><key>CFBundleExecutable</key><string>KeepVocab</string></dict></plist>`);
    await writePlist('com.keepvocab.app', '1.7.2'); await verifyBundle(bundle, '1.7.2');
    await assert.rejects(verifyBundle(bundle, '1.7.1'), /identity or version/);
    await writePlist('com.other.app', '1.7.2'); await assert.rejects(verifyBundle(bundle, '1.7.2'), /identity or version/);
  }
});
