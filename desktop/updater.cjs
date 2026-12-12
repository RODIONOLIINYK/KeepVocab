const { app, ipcMain, net, BrowserWindow } = require('electron');
const { mkdir, rm } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { downloadVerifiedUpdate } = require('./updateDownload.cjs');
const { prepareMacUpdate, launchMacUpdate } = require('./macUpdate.cjs');

function configureUpdater(isAppUrl, beforeQuit = () => {}) {
  let offered = null, inFlight = null, installing = null;
  const notify = detail => BrowserWindow.getAllWindows().forEach(w => {
    if (!w.webContents.isDestroyed() && isAppUrl(w.webContents.getURL())) w.webContents.send('keepvocab:update-progress', detail);
  });
  const check = () => !app.isPackaged ? Promise.resolve({ status: 'development', currentVersion: app.getVersion() }) : (inFlight ||= (async () => {
    const { RELEASE_API, releaseUpdateState } = await import(pathToFileURL(path.join(__dirname, '../www/js/services/appUpdates.js')).href);
    const res = await net.fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('Cannot check for updates right now. Please try again later.');
    const result = releaseUpdateState(await res.json(), process.platform, app.getVersion(), app.runningUnderARM64Translation ? 'arm64' : process.arch);
    offered = result.update;
    return result;
  })().finally(() => { inFlight = null; }));
  const install = () => {
    if (installing) return installing;
    if (!offered) return Promise.reject(new Error('Check for an update first.'));
    return (installing = (async () => {
      const update = { ...offered }, dir = path.join(app.getPath('userData'), 'updates'), dest = path.join(dir, path.basename(update.name));
      await mkdir(dir, { recursive: true });
      await downloadVerifiedUpdate(update, dest, (...a) => net.fetch(...a), notify);
      const prepared = await prepareMacUpdate({ dmg: dest, executable: app.getPath('exe'), version: update.version, updatesDirectory: dir, onProgress: notify });
      await launchMacUpdate(prepared, process.pid, dir);
      await rm(dest, { force: true }).catch(() => {});
      setTimeout(() => { beforeQuit(); app.quit(); }, 500);
      return { status: 'installing', message: 'Restarting KeepVocab to install the update. Your Library and progress stay saved.' };
    })().finally(() => { installing = null; }));
  };
  const guard = e => { if (!isAppUrl(e.senderFrame?.url || '')) throw new Error('Untrusted update request.'); };
  ipcMain.handle('keepvocab:check-update', e => { guard(e); return check(); });
  ipcMain.handle('keepvocab:install-update', e => { guard(e); return install(); });
}

module.exports = { configureUpdater };
