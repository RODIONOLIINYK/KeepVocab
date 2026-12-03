const { app, BrowserWindow, dialog, ipcMain, nativeImage, net, protocol, screen, session, shell, systemPreferences, Tray } = require('electron');
const { access, readFile, stat } = require('node:fs/promises');
const path = require('node:path');
const { modelStorageRoot, migrateBundleModelCache, modelStorageOperation, handleModelStorageRequest } = require('./modelStorage.cjs');

const APP_HOST = '127.0.0.1';
const APP_PORT = 8085;
const APP_ORIGIN = `http://${APP_HOST}:${APP_PORT}`;
const ALLOWED_POPUP_HOSTS = new Set(['accounts.google.com']);

const MIME_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.ico', 'image/x-icon'],
  ['.jpeg', 'image/jpeg'],
  ['.jpg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
]);

let mainWindow;
let mainWindowReady = false;
let shouldShowMainWindow = true;
let quickAddWindow;
let menuBarTray;
let isQuitting = false;
let microphoneAccessPromise = null;
const backgroundDrivePopups = new WeakMap();

function isAppUrl(rawUrl) {
  try {
    return new URL(rawUrl).origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function isAllowedPopup(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && ALLOWED_POPUP_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function isBackgroundDrivePopup(url) {
  return isAllowedPopup(url) && new URL(url).searchParams.get('prompt') === 'none';
}

function contentTypeFor(filePath) {
  return MIME_TYPES.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

async function resolveAsset(webRoot, rawPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = path.resolve(webRoot, relativePath);
  const rootPrefix = `${path.resolve(webRoot)}${path.sep}`;
  if (!candidate.startsWith(rootPrefix)) return null;

  try {
    const assetStat = await stat(candidate);
    if (assetStat.isFile()) return candidate;
  } catch {
    // The route fallback below lets hash/history navigation reopen the app shell.
  }

  if (!path.extname(relativePath)) return path.join(webRoot, 'index.html');
  return null;
}

async function handleAssetRequest(webRoot, request) {
  if (!['GET', 'HEAD'].includes(request.method || 'GET')) {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }

  const requestUrl = new URL(request.url);
  if (requestUrl.pathname.startsWith('/_keepvocab_models/')) return handleModelStorageRequest(modelStorageRoot(app), request);
  const assetPath = await resolveAsset(webRoot, requestUrl.pathname);
  if (!assetPath) {
    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const assetStat = await stat(assetPath);
  const body = request.method === 'HEAD' ? null : await readFile(assetPath);
  return new Response(body, { headers: {
    'Cache-Control': 'no-cache',
    'Content-Length': String(assetStat.size),
    'Content-Type': contentTypeFor(assetPath),
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'X-Content-Type-Options': 'nosniff',
  } });
}

async function configureAppProtocol() {
  const webRoot = path.join(app.getAppPath(), 'www');
  await access(path.join(webRoot, 'index.html'));

  protocol.handle('http', request => {
    if (!isAppUrl(request.url)) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    return handleAssetRequest(webRoot, request).catch(error => {
      console.error('Failed to serve a KeepVocab asset.', error);
      return new Response('KeepVocab could not load this asset.', {
        status: 500,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    });
  });
}

function configurePermissions() {
  const allowedPermissions = new Set(['media']);
  const isAllowed = (webContents, permission, requestingOrigin) => {
    const origin = requestingOrigin || webContents?.getURL();
    return allowedPermissions.has(permission) && isAppUrl(origin);
  };

  session.defaultSession.setPermissionCheckHandler(isAllowed);
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(isAllowed(webContents, permission, details.requestingUrl));
  });
}

function requestMicrophoneAccess() {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return Promise.resolve(true);
  if (status === 'denied' || status === 'restricted') return Promise.resolve(false);
  if (!microphoneAccessPromise) {
    microphoneAccessPromise = systemPreferences.askForMediaAccess('microphone')
      .catch(error => {
        console.warn('Native microphone permission preflight was unavailable; falling back to Chromium.', error);
        return true;
      })
      .finally(() => { microphoneAccessPromise = null; });
  }
  return microphoneAccessPromise;
}

function configureDesktopBridge() {
  ipcMain.handle('keepvocab:request-microphone-access', () => requestMicrophoneAccess());
  ipcMain.handle('keepvocab:prepare-drive-consent', event => {
    if (!isAppUrl(event.senderFrame?.url || '')) throw new Error('Drive consent is only available inside KeepVocab.');
    const renewal = backgroundDrivePopups.get(event.sender);
    if (renewal) renewal.allowConsent = true;
  });
  ipcMain.handle('keepvocab:model-storage', (event, args) => {
    if (!isAppUrl(event.senderFrame?.url || '')) throw new Error('Model storage is only available inside KeepVocab.');
    return modelStorageOperation(modelStorageRoot(app), args);
  });
}

function configureNavigation(window) {
  const opener = window.webContents;
  opener.setWindowOpenHandler(({ url }) => {
    if (isAllowedPopup(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          // Google calls focus() even for silent token renewal.
          ...(isBackgroundDrivePopup(url) ? { show: false, focusable: false, skipTaskbar: true } : {}),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }

    if (url.startsWith('https:')) void shell.openExternal(url);
    return { action: 'deny' };
  });

  opener.on('did-create-window', (popup, { url }) => {
    if (!isBackgroundDrivePopup(url)) return;
    backgroundDrivePopups.get(opener)?.popup.destroy();
    const renewal = { popup, allowConsent: false };
    backgroundDrivePopups.set(opener, renewal);
    const timeout = setTimeout(() => popup.destroy(), 30_000);
    const forgetRenewal = () => {
      clearTimeout(timeout);
      if (backgroundDrivePopups.get(opener) === renewal) backgroundDrivePopups.delete(opener);
    };
    popup.once('closed', forgetRenewal);
    popup.webContents.on('did-start-navigation', ({ url: destination, isMainFrame }) => {
      if (!renewal.allowConsent || !isMainFrame || !isAllowedPopup(destination)
        || new URL(destination).searchParams.get('prompt') !== 'consent') return;
      renewal.allowConsent = false;
      forgetRenewal();
      popup.setSkipTaskbar(false);
      popup.setFocusable(true);
      popup.show();
    });
  });

  opener.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (url.startsWith('https:')) void shell.openExternal(url);
  });
}

function configureSmokeTest(window) {
  if (!process.argv.includes('--keepvocab-smoke-test')) return;

  window.webContents.once('did-finish-load', async () => {
    try {
      const result = await window.webContents.executeJavaScript(`new Promise(resolve => {
        setTimeout(() => resolve({
          title: document.title,
          origin: location.origin,
          hasAppShell: Boolean(document.querySelector('.app-container')),
          serviceWorkerControlled: Boolean(navigator.serviceWorker?.controller),
        }), 1000);
      })`);
      console.log(`KEEPVOCAB_SMOKE_TEST ${JSON.stringify(result)}`);
      app.exit(result.hasAppShell && result.origin === APP_ORIGIN ? 0 : 1);
    } catch (error) {
      console.error('KEEPVOCAB_SMOKE_TEST failed', error);
      app.exit(1);
    }
  });
}

function showMainWindow() {
  shouldShowMainWindow = true;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (process.platform === 'darwin') {
    app.dock?.show?.();
    app.show?.();
  }
  if (!mainWindowReady) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

function createMainWindow() {
  mainWindowReady = false;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 390,
    minHeight: 640,
    show: false,
    title: 'KeepVocab',
    backgroundColor: '#f8fafc',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
    },
  });

  configureNavigation(mainWindow);
  configureSmokeTest(mainWindow);
  mainWindow.once('ready-to-show', () => {
    mainWindowReady = true;
    if (shouldShowMainWindow) showMainWindow();
  });
  mainWindow.on('close', event => {
    if (process.platform !== 'darwin' || isQuitting) return;
    event.preventDefault();
    shouldShowMainWindow = false;
    if (mainWindow.isFullScreen()) {
      mainWindow.once('leave-full-screen', () => {
        if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      });
      mainWindow.setFullScreen(false);
      return;
    }
    mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    mainWindowReady = false;
    mainWindow = null;
  });
  void mainWindow.loadURL(APP_ORIGIN);
}

function positionQuickAddWindow(trayBounds = menuBarTray?.getBounds()) {
  if (!quickAddWindow) return;
  const windowBounds = quickAddWindow.getBounds();
  const anchor = trayBounds || { x: 0, y: 0, width: 0, height: 0 };
  const display = screen.getDisplayNearestPoint({ x: anchor.x, y: anchor.y });
  const workArea = display.workArea;
  const x = Math.max(workArea.x + 8, Math.min(
    Math.round(anchor.x + anchor.width / 2 - windowBounds.width / 2),
    workArea.x + workArea.width - windowBounds.width - 8,
  ));
  const y = Math.max(workArea.y + 8, anchor.y + anchor.height + 6);
  quickAddWindow.setSize(Math.min(windowBounds.width, workArea.width - 16), Math.min(windowBounds.height, workArea.y + workArea.height - y - 8));
  quickAddWindow.setPosition(x, y, false);
}

function createQuickAddWindow() {
  quickAddWindow = new BrowserWindow({
    width: 520,
    height: 680,
    minWidth: 380,
    minHeight: 440,
    show: false,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
    },
  });
  quickAddWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  quickAddWindow.on('blur', () => quickAddWindow?.hide());
  quickAddWindow.on('close', event => {
    if (isQuitting) return;
    event.preventDefault();
    quickAddWindow.hide();
  });
  void quickAddWindow.loadURL(`${APP_ORIGIN}/quick-add.html`);
}

function showQuickAddWindow(trayBounds) {
  if (quickAddWindow && !quickAddWindow.isDestroyed() && quickAddWindow.isVisible()) {
    quickAddWindow.hide();
    return;
  }
  if (!quickAddWindow || quickAddWindow.isDestroyed()) createQuickAddWindow();
  positionQuickAddWindow(trayBounds);
  quickAddWindow.show();
  quickAddWindow.focus();
}

function configureMenuBarQuickAdd() {
  const iconName = process.platform === 'darwin'
    ? 'keepvocab-menubarTemplate.png'
    : 'keepvocab-mark-v2-192.png';
  const iconPath = path.join(app.getAppPath(), 'www', 'icons', iconName);
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
  if (icon.isEmpty()) throw new Error(`The menu-bar icon could not be loaded from ${iconPath}.`);
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  menuBarTray = new Tray(icon);
  menuBarTray.setToolTip('KeepVocab quick add');
  menuBarTray.on('click', (_event, bounds) => showQuickAddWindow(bounds));
  createQuickAddWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(async () => {
    try {
      if (process.platform === 'darwin') app.dock?.show?.();
      if (app.isPackaged) {
        await migrateBundleModelCache(modelStorageRoot(app), path.join(process.resourcesPath, 'model-cache'))
          .catch(error => console.warn('Could not migrate downloaded models.', error));
      }
      await configureAppProtocol();
      configurePermissions();
      configureDesktopBridge();
      require('./updater.cjs').configureUpdater(isAppUrl, () => { isQuitting = true; });
      createMainWindow();
      configureMenuBarQuickAdd();
    } catch (error) {
      dialog.showErrorBox(
        'KeepVocab could not start',
        `The packaged app assets could not be loaded.\n\n${error?.message || error}`,
      );
      app.quit();
    }
  });

  app.on('activate', () => {
    showMainWindow();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
});
