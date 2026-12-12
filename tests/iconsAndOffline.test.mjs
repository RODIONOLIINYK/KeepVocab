import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { collectIconSources, FONT_AWESOME_VERSION, getIconMappings, getIconReferences, getUtilityClasses, subsetIconCss, validateIconReferences } from '../scripts/vendor-icons.mjs';

const swSource = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

function offlineWorker(entries = new Map()) {
  const listeners = new Map(), lookups = [];
  vm.runInNewContext(swSource, {
    self: { location: { href: 'https://keepvocab.test/sw.js', origin: 'https://keepvocab.test' }, addEventListener: (t, cb) => listeners.set(t, cb) },
    URL, Response, fetch: async () => { throw new Error('offline'); },
    caches: { match: async (req, opts) => { const key = typeof req === 'string' ? req : req.url; lookups.push(key); return entries.get(opts?.ignoreSearch ? new URL(key).pathname : key); } }
  });
  return { lookups, request(path, mode = 'cors') { let res; listeners.get('fetch')({ request: { url: `https://keepvocab.test${path}`, method: 'GET', mode }, respondWith(v) { res = v; } }); return res; } };
}

test('bundled icons cover every app reference offline and reject invalid styles or subsets cleanly', async () => {
  const [sources, css, manifestText] = await Promise.all([collectIconSources(), readFile(new URL('../css/icons.css', import.meta.url), 'utf8'), readFile(new URL('../assets/fontawesome-icons.json', import.meta.url), 'utf8')]);
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.version, FONT_AWESOME_VERSION);
  const refs = getIconReferences(sources, manifest.utilityClasses);
  validateIconReferences(refs, manifest.icons);
  const mappings = getIconMappings(css);
  for (const { name, file, line } of refs) assert.equal(mappings.get(name), manifest.icons[name].unicode, `${file}:${line}: ${name}`);
  assert.equal((css.match(/url\(data:font\/woff2;base64,/g) || []).length, 3);
  assert.doesNotMatch(css, /url\((?!data:)/);

  const badRefs = getIconReferences([{ file: 'view.js', content: '<i class="fa-solid fa-seedling fa-spin"></i>\n<i class="fa-regular fa-seedling"></i>\n<i class="fa-solid fa-sparkles"></i>' }], ['fa-solid', 'fa-regular', 'fa-spin']);
  assert.equal(badRefs.length, 3);
  assert.throws(() => validateIconReferences(badRefs, { 'fa-seedling': { styles: ['solid'] } }), err => {
    assert.match(err.message, /view\.js:2: fa-seedling has no free regular glyph/);
    assert.match(err.message, /view\.js:3: fa-sparkles is not in Font Awesome Free/);
    return true;
  });

  const sampleCss = '.fa-solid{font-weight:900}.fa-spin{animation:spin 2s linear infinite}.fa-seedling:before,.fa-sprout:before{content:"\\f4d8"}.fa-image:before{content:"\\f03e"}.fa-cloud:before{content:"\\f0c2"}';
  const utilities = getUtilityClasses(sampleCss);
  assert.deepEqual(utilities, ['fa-solid', 'fa-spin']);
  const dynRefs = getIconReferences([{ file: 'view.js', content: '<i class="fa-solid ${ready ? \'fa-sprout\' : \'fa-image\'} fa-spin"></i>' }], utilities);
  assert.deepEqual(dynRefs.map(({ name, style }) => [name, style]), [['fa-sprout', 'solid'], ['fa-image', 'solid']]);
  const subset = subsetIconCss(sampleCss, new Set(dynRefs.map(({ name }) => name)));
  for (const re of [/\.fa-seedling:before,\.fa-sprout:before/, /\.fa-image:before/, /\.fa-spin\{/]) assert.match(subset, re);
  assert.doesNotMatch(subset, /\.fa-cloud:before/);
});

test('service worker serves cached shell/assets offline and fails uncached resources without HTML fallback', async () => {
  const shell = new Response('<!doctype html><title>KeepVocab</title>', { headers: { 'Content-Type': 'text/html' } });
  assert.equal(await offlineWorker(new Map([['./index.html', shell]])).request('/unknown-route', 'navigate'), shell);

  const mod = new Response('export const ready = true;', { headers: { 'Content-Type': 'text/javascript' } });
  const modWorker = offlineWorker(new Map([['/js/ready.js', mod]]));
  assert.deepEqual([await modWorker.request('/js/ready.js?v=42'), modWorker.lookups], [mod, ['https://keepvocab.test/js/ready.js?v=42']]);

  const missWorker = offlineWorker(new Map([['./index.html', new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })]]));
  for (const path of ['/js/missing.js', '/missing.json', '/missing.png']) {
    const res = await missWorker.request(path);
    assert.deepEqual([res.type, res.status, await res.text()], ['error', 0, ''], path);
  }
  assert.deepEqual([missWorker.lookups.includes('./index.html'), (await offlineWorker().request('/unknown-route', 'navigate')).type], [false, 'error']);
});
