const { mkdir, readFile, writeFile, appendFile, rename, stat, lstat, rm, readdir, copyFile } = require('node:fs/promises');
const path = require('node:path'), { constants, createReadStream } = require('node:fs'), { Readable } = require('node:stream');

const CACHE_RE = /^keepvocab-[a-z0-9-]{1,70}$/, KEY_RE = /^[a-f0-9]{64}$/, META_RE = /^[a-f0-9]{64}\.json$/;
const modelStorageRoot = app => path.join(app.getPath('userData'), app.isPackaged ? 'model-cache' : 'development-model-cache');
const swallowEnoent = fallback => error => { if (error.code === 'ENOENT') return fallback; throw error; };
const writeJsonAtomic = async (tmp, dest, data) => { await writeFile(tmp, JSON.stringify(data)); await rename(tmp, dest); };

async function migrateBundleModelCache(root, legacyRoot) {
  const marker = path.join(root, '.bundle-cache-migrated');
  if (await lstat(marker).catch(swallowEnoent(null)) || !(await lstat(legacyRoot).catch(swallowEnoent(null)))?.isDirectory()) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(legacyRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !CACHE_RE.test(entry.name)) continue;
    const cache = entry.name, from = path.join(legacyRoot, cache), to = path.join(root, cache);
    for (const meta of await readdir(from, { withFileTypes: true })) {
      if (!meta.isFile() || !META_RE.test(meta.name)) continue;
      const key = meta.name.slice(0, -5), file = await lstat(path.join(from, key)).catch(swallowEnoent(null));
      if (!file?.isFile() || !file.size) continue;
      let info; try { info = JSON.parse(await readFile(path.join(from, meta.name), 'utf8')); } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      if (info?.size !== file.size || (await modelStorageOperation(root, { action: 'stat', cache, key })).size > 0) continue;
      await mkdir(to, { recursive: true });
      const tmp = path.join(to, `${key}.migration`);
      await copyFile(path.join(from, key), tmp, constants.COPYFILE_FICLONE); await rename(tmp, path.join(to, key));
      await writeJsonAtomic(tmp, path.join(to, meta.name), info);
    }
  }
  await writeFile(marker, '');
}

async function modelStorageOperation(root, args) {
  const { action, cache, key, token = '' } = args;
  if (action === 'caches') return { names: (await readdir(root, { withFileTypes: true }).catch(swallowEnoent([]))).filter(e => e.isDirectory()).map(e => e.name) };
  if (!CACHE_RE.test(cache || '')) throw new Error('Invalid model cache.');
  const dir = path.join(root, cache);
  if (action === 'drop') { await rm(dir, { recursive: true, force: true }); return {}; }
  if (action === 'keys') return { urls: await Promise.all((await readdir(dir).catch(swallowEnoent([]))).filter(n => META_RE.test(n)).map(async n => JSON.parse(await readFile(path.join(dir, n), 'utf8')).url)) };
  if (!KEY_RE.test(key || '')) throw new Error('Invalid model file key.');
  const file = path.join(dir, key), metadata = `${file}.json`;
  if (action === 'stat') return (async () => { const info = JSON.parse(await readFile(metadata, 'utf8')); return (await stat(file)).size === info.size ? { ...info, readUrl: `/_keepvocab_models/${cache}/${key}` } : {}; })().catch(swallowEnoent({}));
  if (action === 'delete') { await rm(metadata, { force: true }); await rm(file, { force: true }); return {}; }
  if (!/^[a-f0-9]{16,64}$/.test(token)) throw new Error('Invalid download token.');
  const temporary = `${file}.${token}.part`;
  await mkdir(dir, { recursive: true });
  if (action === 'write') {
    const buf = Buffer.from(args.data, 'base64');
    if (buf.length > 1024 * 1024 || !Number.isSafeInteger(args.offset) || args.offset < 0) throw new Error('Invalid model chunk.');
    if (args.offset === 0) await writeFile(temporary, buf);
    else { if ((await stat(temporary)).size !== args.offset) throw new Error('Model chunk out of order.'); await appendFile(temporary, buf); }
    return {};
  }
  if (action === 'commit') {
    if ((await stat(temporary)).size !== args.size) throw new Error('Incomplete model download.');
    await rename(temporary, file); await writeJsonAtomic(`${metadata}.${token}`, metadata, { size: args.size, headers: args.headers, url: args.url });
    return {};
  }
  if (action === 'abort') { await rm(temporary, { force: true }); return {}; }
  throw new Error('Unsupported model operation.');
}

async function handleModelStorageRequest(root, request) {
  const match = /^\/_keepvocab_models\/(keepvocab-[a-z0-9-]{1,70})\/([a-f0-9]{64})$/.exec(new URL(request.url).pathname);
  if (!match) return new Response(null, { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  const [, cache, key] = match, info = await modelStorageOperation(root, { action: 'stat', cache, key });
  if (!(info.size > 0)) return new Response(null, { status: 404 });
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path.join(root, cache, key)));
  return new Response(body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(info.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

module.exports = { modelStorageRoot, migrateBundleModelCache, modelStorageOperation, handleModelStorageRequest };
