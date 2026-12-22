// The system picker grants access to one file. Drive handles delivery between devices.
export function backupFileBridge() {
  if (globalThis.keepVocabDesktop?.backupFile) return globalThis.keepVocabDesktop.backupFile;
  const cap = globalThis.Capacitor;
  if (cap?.getPlatform?.() !== 'android') {
    return globalThis.showOpenFilePicker && globalThis.showSaveFilePicker && globalThis.indexedDB ? browserBackup : null;
  }
  const plugin = cap.Plugins?.BackupFile || cap.registerPlugin?.('BackupFile');
  return plugin ? args => plugin.operate(args) : null;
}

const format = 'KeepVocab/1';
export const emptyBackup = JSON.stringify({ format, files: [] });

// Present the same logical monthly files and per-device histories as the Drive API.
// This keeps deletion, review replay and preferences on a single merge path.
export async function readBackupFile(operate, sanitize, previous, { conditionalWrite = false } = {}) {
  if (!operate) throw new Error('Open the installed app to access your backup.');
  // Native writes already re-read the document and compare its digest. Only
  // a guaranteed write may defer validation to that check (one provider read).
  if (conditionalWrite && previous?.version) return fileBackend(operate, sanitize, previous.version, new Map(previous.files), true);
  const { text, version } = await operate({ action: 'read', version: previous?.version });
  // Copy the index, not the payloads. Failed writes must never mutate the last good snapshot.
  if (version && version === previous?.version) return fileBackend(operate, sanitize, version, new Map(previous.files));
  return fileBackend(operate, sanitize, version, parseArchive(text, version, sanitize));
}

function parseArchive(text, version, sanitize) {
  let archive;
  try { archive = JSON.parse(text); } catch { /* reject malformed documents below */ }
  const invalid = () => Object.assign(new Error('Choose an existing KeepVocab.json backup file.'), { code: 'INVALID_BACKUP' });
  if (archive?.format !== format || !Array.isArray(archive.files) || !version) throw invalid();
  const files = new Map();
  for (const entry of archive.files) {
    const props = entry?.appProperties, data = entry?.payload;
    if (!entry?.id || files.has(entry.id) || data?.schemaVersion !== 2 || data.app !== 'KeepVocab') throw invalid();
    switch (props?.kind) {
      case 'month':
        if (!props.monthYear || data.monthYear !== props.monthYear || !Array.isArray(data.words) || !Array.isArray(data.tombstones)) throw invalid();
        break;
      case 'settings':
        if (!data.settings || typeof data.settings !== 'object') throw invalid();
        break;
      case 'reviews':
        if (!props.deviceId || !Array.isArray(data.events)) throw invalid();
        break;
      case 'image-feedback-v2':
        if (!props.deviceId || data.formatVersion !== 2 || !Array.isArray(data.records)) throw invalid();
        break;
      default: throw invalid();
    }
    files.set(entry.id, sanitize(entry));
  }
  return files;
}

function fileBackend(operate, sanitize, version, files, conditionalWrite = false) {
  let changed = false;
  return {
    version,
    listBackupFiles: () => [...files.values()],
    readBackupFiles: () => new Map([...files].map(([id, file]) => [id, file.payload])),
    createJsonFile(_folder, name, kind, payload, monthYear = '', props = {}) {
      const id = globalThis.crypto.randomUUID();
      files.set(id, { id, name, appProperties: { kind, monthYear, ...props }, payload: sanitize(payload) });
      changed = true;
    },
    updateJsonFile(id, payload) {
      files.set(id, { ...files.get(id), payload: sanitize(payload) });
      changed = true;
    },
    async commit() {
      if (conditionalWrite && !changed) throw Object.assign(new Error('Recheck the backup before merging.'), { status: 412 });
      if (!changed) return { version, files };
      const text = JSON.stringify({ format, files: [...files.values()] });
      const result = await operate({ action: 'write', version, text });
      if (result?.conflict) throw Object.assign(new Error('Backup changed on another device. Sync again.'), { status: 412 });
      return { version: result?.version, files };
    }
  };
}

// Desktop browsers that support the File System Access API can reuse a chosen
// handle after reload. Permission prompts are only made during a user gesture.
async function browserHandle(action, handle) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('keepvocab-backup-file', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('files');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('files', action === 'read' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('files');
      const req = action === 'read' ? store.get('selected') : action === 'disconnect'
        ? store.delete('selected') : store.put(handle, 'selected');
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

async function browserDigest(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).join('.');
}

async function browserSnapshot(handle) {
  const file = await handle.getFile();
  if (file.size > 32 * 1024 * 1024) throw new Error('Choose a backup up to 32 MB.');
  const text = await file.text();
  return { text, version: await browserDigest(text) };
}

async function browserBackup({ action, text, version }) {
  if (action === 'disconnect') return browserHandle(action);
  const choosing = action === 'create' || action === 'open';
  const permission = { mode: 'readwrite' };
  let handle;
  if (choosing) {
    const types = [{ description: 'KeepVocab backup', accept: { 'application/json': ['.json'] } }];
    try {
      handle = action === 'create' ? await showSaveFilePicker({ suggestedName: 'KeepVocab.json', types })
        : (await showOpenFilePicker({ types }))[0];
    } catch (error) {
      if (error.name === 'AbortError') return { cancelled: true };
      throw error;
    }
    if (await handle.requestPermission(permission) !== 'granted') throw new Error('Allow changes to the backup file.');
  } else {
    handle = await browserHandle('read');
    if (!handle || await handle.queryPermission(permission) !== 'granted') {
      throw new Error('Disconnect and open the same backup file again to restore permission.');
    }
  }
  const current = await browserSnapshot(handle);
  if (action === 'read') return current;
  if (action === 'write' && current.version !== version) return { conflict: true };
  if (action === 'create' && current.text) throw new Error('Choose a new filename or open the existing backup.');
  if (action === 'create' || action === 'write') {
    if (new Blob([text]).size > 32 * 1024 * 1024) throw new Error('Backup exceeds 32 MB.');
    const stream = await handle.createWritable();
    await stream.write(text);
    await stream.close();
  }
  if (choosing) await browserHandle('save', handle);
  return action === 'write' ? { version: await browserDigest(text) } : { name: handle.name };
}
