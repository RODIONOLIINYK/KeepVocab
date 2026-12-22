const { readFile, writeFile, rename, rm, lstat } = require('node:fs/promises');
const { randomUUID, createHash } = require('node:crypto');
const path = require('node:path');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 32 * 1024 * 1024;
async function snapshot(file, knownVersion) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit) throw new Error('Choose a regular KeepVocab backup up to 32 MB.');
  const data = await readFile(file);
  const version = digest(data);
  return version === knownVersion ? { version } : { text: data.toString('utf8'), version };
}

// Paths come only from the native chooser. The renderer never supplies a path.
async function backupFileOperation(dialog, directory, { action, text, version }) {
  const selection = path.join(directory, 'backup-selection.json');
  if (action === 'disconnect') {
    await rm(selection, { force: true });
    return {};
  }
  if (action === 'create' || action === 'open') {
    const options = { filters: [{ name: 'KeepVocab backup', extensions: ['json'] }] };
    const file = action === 'create'
      ? (await dialog.showSaveDialog({ ...options, defaultPath: 'KeepVocab.json', title: 'Save in Google Drive' })).filePath
      : (await dialog.showOpenDialog({ ...options, properties: ['openFile'], title: 'Open a KeepVocab backup' })).filePaths[0];
    if (!file) return { cancelled: true };
    if (action === 'create') await writeFile(file, text, { flag: 'wx', mode: 0o600 });
    const initial = await snapshot(file);
    if (JSON.parse(initial.text)?.format !== 'KeepVocab/1') throw new Error('Choose a KeepVocab backup file.');
    await writeFile(selection, JSON.stringify(file), { mode: 0o600 });
    return { name: path.basename(file) };
  }
  const file = JSON.parse(await readFile(selection, 'utf8'));
  if (action === 'read') return snapshot(file, version);
  if (action !== 'write' || JSON.parse(text)?.format !== 'KeepVocab/1') throw new Error('Invalid backup request.');
  if (Buffer.byteLength(text) > limit) throw new Error('Backup exceeds 32 MB.');
  const tmp = path.join(path.dirname(file), `.keepvocab-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    if ((await snapshot(file, version)).version !== version) return { conflict: true };
    await rename(tmp, file);
    return { version: digest(text) };
  } finally { await rm(tmp, { force: true }); }
}

module.exports = { backupFileOperation };
