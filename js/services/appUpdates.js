import { APP_VERSION } from './version.js?v=18908';
export { APP_VERSION };
export const RELEASE_API = 'https://api.github.com/repos/RODIONOLIINYK/KeepVocab/releases/latest';
const RELEASE_PREFIX = 'https://github.com/RODIONOLIINYK/KeepVocab/releases/download/';
const SEMVER_RE = /^v?\d+\.\d+\.\d+$/;
const parseVer = v => (SEMVER_RE.test(String(v)) ? String(v).replace(/^v/, '').split('.').map(Number) : null);
const androidUpdater = () => { const c = globalThis.Capacitor; return c?.getPlatform?.() === 'android' ? (c.Plugins?.AppUpdate || c.registerPlugin?.('AppUpdate')) : null; };

export function compareVersions(a, b) {
  const l = parseVer(a), r = parseVer(b);
  if (!l || !r) return 0;
  for (let i = 0; i < 3; i++) if (l[i] !== r[i]) return l[i] > r[i] ? 1 : -1;
  return 0;
}

export function selectRelease(release, platform, currentVersion = APP_VERSION, arch) {
  if (!release || release.draft || release.prerelease || compareVersions(release.tag_name, currentVersion) <= 0) return null;
  const version = release.tag_name.replace(/^v/, ''), assets = Array.isArray(release.assets) ? release.assets : [];
  const suffixes = platform === 'android' ? [/-Android-(?:debug|release)\.apk$/]
    : platform === 'darwin' ? [...(['arm64', 'x64'].includes(arch) ? [new RegExp(`-macOS-${arch}\\.dmg$`)] : []), /-macOS-universal\.dmg$/] : [];
  const asset = suffixes.map(re => assets.find(a => a.name?.startsWith(`KeepVocab-${version}-`) && re.test(a.name) && a.browser_download_url?.startsWith(`${RELEASE_PREFIX}${release.tag_name}/`) && /^sha256:[a-f0-9]{64}$/i.test(a.digest || '') && a.size > 0 && a.size < 600_000_000)).find(Boolean);
  return asset ? { version, url: asset.browser_download_url, name: asset.name, sha256: asset.digest.slice(7).toLowerCase(), size: asset.size } : null;
}

export function releaseUpdateState(release, platform, currentVersion = APP_VERSION, arch) {
  if (!SEMVER_RE.test(String(release?.tag_name)) || !/^\d+\.\d+\.\d+$/.test(String(currentVersion))) throw new Error('The update server returned invalid version information. Please try again later.');
  const update = selectRelease(release, platform, currentVersion, arch);
  if (update) return { status: 'available', currentVersion, update };
  if (!release.draft && !release.prerelease && compareVersions(release.tag_name, currentVersion) > 0) {
    const latestVersion = release.tag_name.replace(/^v/, '');
    const reason = platform === 'darwin' && arch === 'x64' ? 'New Mac releases support Apple Silicon only.' : 'No compatible, verified installer is available for this installation.';
    return { status: 'unavailable', currentVersion, latestVersion, update: null, message: `Version ${latestVersion} is newer than your installed ${currentVersion}. ${reason} Open downloads for installation options.` };
  }
  return { status: 'current', currentVersion, update: null };
}

export async function checkAppUpdate() {
  if (globalThis.keepVocabDesktop?.checkForUpdates) return globalThis.keepVocabDesktop.checkForUpdates();
  const android = androidUpdater();
  if (android) {
    const { version } = await android.getVersion();
    const res = await fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error('Cannot check for updates right now. Try again when you are online.');
    return releaseUpdateState(await res.json(), 'android', version);
  }
  const reg = await globalThis.navigator?.serviceWorker?.getRegistration();
  if (!reg) return { status: 'development', currentVersion: APP_VERSION };
  await reg.update();
  return { status: reg.waiting ? 'web-ready' : 'web-current', currentVersion: APP_VERSION };
}

export async function installAppUpdate(update) {
  if (globalThis.keepVocabDesktop?.installUpdate) return globalThis.keepVocabDesktop.installUpdate();
  const android = androidUpdater();
  if (android) return android.downloadAndInstall({ url: update.url, sha256: update.sha256 || '', size: Number(update.size) || 0 });
  const reg = await globalThis.navigator?.serviceWorker?.getRegistration();
  if (reg?.waiting) { navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true }); reg.waiting.postMessage({ type: 'ACTIVATE_UPDATE' }); }
  return { status: 'web-ready' };
}

let pendingCheck = null;
export function startAutomaticUpdateChecks(target = globalThis) {
  if (!target.document || target.__keepVocabUpdateChecks) return;
  target.__keepVocabUpdateChecks = true;
  const check = () => { if (!target.document.hidden && target.navigator?.onLine !== false && !pendingCheck) pendingCheck = checkAppUpdate().catch(() => {}).finally(() => { pendingCheck = null; }); };
  target.setTimeout(check, 15_000); target.setInterval(check, 6 * 60 * 60_000);
  target.document.addEventListener('visibilitychange', () => {
    if (target.document.hidden) return;
    if (Date.now() - Number(target.sessionStorage.getItem('keepvocab_update_checked_at') || 0) > 3_600_000) { target.sessionStorage.setItem('keepvocab_update_checked_at', String(Date.now())); check(); }
  });
}
