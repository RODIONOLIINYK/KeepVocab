const { backupFileOperation } = require('./backupFile.cjs');
const { app, BrowserWindow, dialog, ipcMain, nativeImage, net, protocol, screen, session, shell, systemPreferences, Tray } = require('electron');
const { access, readFile, stat } = require('node:fs/promises');
const path = require('node:path');
const { modelStorageRoot, migrateBundleModelCache, modelStorageOperation, handleModelStorageRequest } = require('./modelStorage.cjs');

const APP_HOST = '127.0.0.1';
const APP_PORT = 8085;
const APP_ORIGIN = `http://${APP_HOST}:${APP_PORT}`;
const MIME_TYPES = { '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2' };

let mainWindow, quickAddWindow, menuBarTray, mainWindowReady = false, shouldShowMainWindow = true, isQuitting = false, microphoneAccessPromise = null;
const backgroundDrivePopups = new WeakMap();
const isAppUrl = raw => { try { return new URL(raw).origin === APP_ORIGIN; } catch { return false; } };
const isAllowedPopup = raw => { try { const u = new URL(raw); return u.protocol === 'https:' && u.hostname === 'accounts.google.com'; } catch { return false; } };
const isBackgroundDrivePopup = url => isAllowedPopup(url) && new URL(url).searchParams.get('prompt') === 'none';

async function resolveAsset(webRoot, rawPathname) {
  let pathname; try { pathname = decodeURIComponent(rawPathname); } catch { return null; }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''), candidate = path.resolve(webRoot, relative);
  if (!candidate.startsWith(`${path.resolve(webRoot)}${path.sep}`)) return null;
  try { if ((await stat(candidate)).isFile()) return candidate; } catch {}
  return !path.extname(relative) ? path.join(webRoot, 'index.html') : null;
}

async function handleAssetRequest(webRoot, request) {
  if (!['GET', 'HEAD'].includes(request.method || 'GET')) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  const { pathname } = new URL(request.url);
  if (pathname.startsWith('/_keepvocab_models/')) return handleModelStorageRequest(modelStorageRoot(app), request);
  const assetPath = await resolveAsset(webRoot, pathname);
  if (!assetPath) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const { size } = await stat(assetPath), body = request.method === 'HEAD' ? null : await readFile(assetPath);
  return new Response(body, { headers: { 'Cache-Control': 'no-cache', 'Content-Length': String(size), 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups', 'Content-Type': MIME_TYPES[path.extname(assetPath).toLowerCase()] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' } });
}

async function configureAppProtocol() {
  const webRoot = path.join(app.getAppPath(), 'www');
  await access(path.join(webRoot, 'index.html'));
  protocol.handle('http', request => {
    if (!isAppUrl(request.url)) return net.fetch(request, { bypassCustomProtocolHandlers: true });
    return handleAssetRequest(webRoot, request).catch(error => {
      console.error('Failed to serve a KeepVocab asset.', error);
      return new Response('KeepVocab could not load this asset.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    });
  });
}

function configurePermissionsAndBridge() {
  const isAllowed = (wc, permission, origin) => permission === 'media' && isAppUrl(origin || wc?.getURL());
  session.defaultSession.setPermissionCheckHandler(isAllowed);
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => cb(isAllowed(wc, permission, details.requestingUrl)));
  ipcMain.handle('keepvocab:request-microphone-access', () => {
    if (process.platform !== 'darwin') return Promise.resolve(true);
    const status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'granted') return Promise.resolve(true);
    if (status === 'denied' || status === 'restricted') return Promise.resolve(false);
    return (microphoneAccessPromise ||= systemPreferences.askForMediaAccess('microphone').catch(() => true).finally(() => { microphoneAccessPromise = null; }));
  });
  ipcMain.handle('keepvocab:prepare-drive-consent', event => {
    if (!isAppUrl(event.senderFrame?.url || '')) throw new Error('Drive consent is only available inside KeepVocab.');
    const renewal = backgroundDrivePopups.get(event.sender);
    if (renewal) renewal.allowConsent = true;
  });
  ipcMain.handle('keepvocab:backup-file', (event, args) => {
    if (!isAppUrl(event.senderFrame?.url || '') || event.sender !== mainWindow?.webContents) throw new Error('Open KeepVocab to manage backups.');
    return backupFileOperation(dialog, app.getPath('userData'), args);
  });
  ipcMain.handle('keepvocab:model-storage', (event, args) => {
    if (!isAppUrl(event.senderFrame?.url || '')) throw new Error('Model storage is only available inside KeepVocab.');
    return modelStorageOperation(modelStorageRoot(app), args);
  });
}

function configureNavigation(win) {
  const opener = win.webContents;
  opener.setWindowOpenHandler(({ url }) => {
    if (isAllowedPopup(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, ...(isBackgroundDrivePopup(url) ? { show: false, focusable: false, skipTaskbar: true } : {}), webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
    }
    if (url.startsWith('https:')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  opener.on('did-create-window', (popup, { url }) => {
    if (!isBackgroundDrivePopup(url)) return;
    backgroundDrivePopups.get(opener)?.popup.destroy();
    const renewal = { popup, allowConsent: false }; backgroundDrivePopups.set(opener, renewal);
    const timeout = setTimeout(() => popup.destroy(), 30_000);
    const forget = () => { clearTimeout(timeout); if (backgroundDrivePopups.get(opener) === renewal) backgroundDrivePopups.delete(opener); };
    popup.once('closed', forget);
    popup.webContents.on('did-start-navigation', ({ url: dest, isMainFrame }) => {
      if (!renewal.allowConsent || !isMainFrame || !isAllowedPopup(dest) || !new URL(dest).searchParams.get('prompt')?.split(' ').includes('consent')) return;
      renewal.allowConsent = false; forget(); popup.setSkipTaskbar(false); popup.setFocusable(true); popup.show();
    });
  });
  opener.on('will-navigate', (event, url) => { if (!isAppUrl(url)) { event.preventDefault(); if (url.startsWith('https:')) void shell.openExternal(url); } });
}

function showMainWindow() {
  shouldShowMainWindow = true;
  if (!mainWindow || mainWindow.isDestroyed()) return createMainWindow();
  if (process.platform === 'darwin') { app.dock?.show?.(); app.show?.(); }
  if (!mainWindowReady) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function createMainWindow() {
  mainWindowReady = false;
  mainWindow = new BrowserWindow({
    width: 1280, height: 820, minWidth: 390, minHeight: 640, show: false, title: 'KeepVocab', backgroundColor: '#f8fafc',
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs'), sandbox: true }
  });
  configureNavigation(mainWindow);
  if (process.argv.includes('--keepvocab-smoke-test')) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const result = await mainWindow.webContents.executeJavaScript(`new Promise(r => setTimeout(() => r({ title: document.title, origin: location.origin, hasAppShell: Boolean(document.querySelector('.app-container')), serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller) }), 1000))`);
        console.log(`KEEPVOCAB_SMOKE_TEST ${JSON.stringify(result)}`);
        app.exit(result.hasAppShell && result.origin === APP_ORIGIN ? 0 : 1);
      } catch (error) { console.error('KEEPVOCAB_SMOKE_TEST failed', error); app.exit(1); }
    });
  }
  mainWindow.once('ready-to-show', () => { mainWindowReady = true; if (shouldShowMainWindow) showMainWindow(); });
  mainWindow.on('close', event => {
    if (process.platform !== 'darwin' || isQuitting) return;
    event.preventDefault();
    shouldShowMainWindow = false;
    if (mainWindow.isFullScreen()) {
      mainWindow.once('leave-full-screen', () => { if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.hide(); });
      return mainWindow.setFullScreen(false);
    }
    mainWindow.hide();
  });
  mainWindow.on('closed', () => { mainWindowReady = false; mainWindow = null; });
  void mainWindow.loadURL(APP_ORIGIN);
}

function createQuickAddWindow() {
  quickAddWindow = new BrowserWindow({
    width: 520, height: 680, minWidth: 380, minHeight: 440, show: false, frame: false, resizable: true, alwaysOnTop: true, skipTaskbar: true, transparent: true, backgroundColor: '#00000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs'), sandbox: true }
  });
  quickAddWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  quickAddWindow.on('blur', () => quickAddWindow?.hide());
  quickAddWindow.on('close', event => { if (!isQuitting) { event.preventDefault(); quickAddWindow.hide(); } });
  void quickAddWindow.loadURL(`${APP_ORIGIN}/quick-add.html`);
}

function showQuickAddWindow(trayBounds = menuBarTray?.getBounds()) {
  if (quickAddWindow && !quickAddWindow.isDestroyed() && quickAddWindow.isVisible()) return quickAddWindow.hide();
  if (!quickAddWindow || quickAddWindow.isDestroyed()) createQuickAddWindow();
  const wb = quickAddWindow.getBounds(), a = trayBounds || { x: 0, y: 0, width: 0, height: 0 }, wa = screen.getDisplayNearestPoint({ x: a.x, y: a.y }).workArea;
  const x = Math.max(wa.x + 8, Math.min(Math.round(a.x + a.width / 2 - wb.width / 2), wa.x + wa.width - wb.width - 8)), y = Math.max(wa.y + 8, a.y + a.height + 6);
  quickAddWindow.setSize(Math.min(wb.width, wa.width - 16), Math.min(wb.height, wa.y + wa.height - y - 8));
  quickAddWindow.setPosition(x, y, false); quickAddWindow.show(); quickAddWindow.focus();
}

function configureMenuBarQuickAdd() {
  const iconName = process.platform === 'darwin' ? 'keepvocab-menubarTemplate.png' : 'keepvocab-mark-v2-192.png';
  const iconPath = path.join(app.getAppPath(), 'www', 'icons', iconName);
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
  if (icon.isEmpty()) throw new Error(`The menu-bar icon could not be loaded from ${iconPath}.`);
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  menuBarTray = new Tray(icon); menuBarTray.setToolTip('KeepVocab quick add');
  menuBarTray.on('click', (_event, bounds) => showQuickAddWindow(bounds));
  createQuickAddWindow();
}

if (!app.requestSingleInstanceLock()) { app.quit(); } else {
  app.on('second-instance', () => { showMainWindow(); });
  app.whenReady().then(async () => {
    try {
      if (process.platform === 'darwin') app.dock?.show?.();
      if (app.isPackaged) await migrateBundleModelCache(modelStorageRoot(app), path.join(process.resourcesPath, 'model-cache')).catch(e => console.warn('Could not migrate downloaded models.', e));
      await configureAppProtocol(); configurePermissionsAndBridge();
      require('./updater.cjs').configureUpdater(isAppUrl, () => { isQuitting = true; });
      createMainWindow(); configureMenuBarQuickAdd();
    } catch (error) {
      dialog.showErrorBox('KeepVocab could not start', `The packaged app assets could not be loaded.\n\n${error?.message || error}`);
      app.quit();
    }
  });
  app.on('activate', () => { showMainWindow(); });
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { isQuitting = true; });
