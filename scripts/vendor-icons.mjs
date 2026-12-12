// Optional maintenance command. Normal builds use committed assets, without network.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export const FONT_AWESOME_VERSION = '6.5.1';
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mappingRule = /((?:\.fa-[a-z0-9-]+:before,?)+)\{content:"(\\[0-9a-f]+)"\}/g;
const iconClass = /\bfa-[a-z0-9-]+\b/g;
const families = new Map([['fa-solid', 'solid'], ['fas', 'solid'], ['fa-regular', 'regular'], ['far', 'regular'], ['fa-brands', 'brands'], ['fab', 'brands']]);

export async function collectIconSources(root = projectRoot) {
  const sources = [];
  const collect = async dir => {
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await collect(file);
      else if (/\.(?:js|html)$/.test(file)) sources.push({ file, content: await readFile(path.join(root, file), 'utf8') });
    }
  };
  await collect('js');
  for (const file of ['index.html', 'quick-add.html']) sources.push({ file, content: await readFile(path.join(root, file), 'utf8') });
  return sources;
}

export const getUtilityClasses = css => [...new Set([...css.replace(mappingRule, '').matchAll(/\.(fa-[a-z0-9-]+)\b/g)].map(m => m[1]))].sort();

export function getIconReferences(sources, utilityClasses) {
  const utilities = new Set(utilityClasses), references = [];
  for (const { file, content } of sources) {
    const classes = [...content.matchAll(/\bclass(?:Name)?\s*=\s*(["'`])([\s\S]*?)\1/g)];
    for (const match of content.matchAll(iconClass)) {
      if (utilities.has(match[0])) continue;
      const attr = classes.find(item => match.index >= item.index && match.index < item.index + item[0].length);
      const style = (attr?.[2].split(/\s+/) || []).map(token => families.get(token)).find(Boolean) || null;
      references.push({ name: match[0], style, file, line: content.slice(0, match.index).split('\n').length });
    }
  }
  return references;
}

export function validateIconReferences(references, icons) {
  const errors = references.flatMap(({ name, style, file, line }) => !icons[name]
    ? [`${file}:${line}: ${name} is not in Font Awesome Free ${FONT_AWESOME_VERSION}.`]
    : style && !icons[name].styles.includes(style)
      ? [`${file}:${line}: ${name} has no free ${style} glyph (available: ${icons[name].styles.join(', ')}).`] : []);
  if (errors.length) throw new Error(`Icon validation failed:\n${[...new Set(errors)].join('\n')}`);
}

export const subsetIconCss = (css, used) => css.replace(mappingRule, (rule, selectors) =>
  [...selectors.matchAll(/\.(fa-[a-z0-9-]+):before/g)].some(m => used.has(m[1])) ? rule : '');

export const getIconMappings = css => new Map([...css.matchAll(mappingRule)]
  .flatMap(m => [...m[1].matchAll(/\.(fa-[a-z0-9-]+):before/g)].map(icon => [icon[1], m[2].slice(1)])));

async function bundleIcons(staging) {
  const download = async file => staging ? readFile(path.join(staging, path.basename(file))) : await fetch(`https://raw.githubusercontent.com/FortAwesome/Font-Awesome/${FONT_AWESOME_VERSION}/${file}`).then(async r => { if (!r.ok) throw new Error(`Could not download icon asset ${file}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); });
  const [sources, cssParts, metaBuf] = await Promise.all([collectIconSources(), Promise.all(['fontawesome.min.css', 'solid.min.css', 'regular.min.css', 'brands.min.css'].map(async f => String(await download(`css/${f}`)))), download('metadata/icons.json')]);
  const available = Object.fromEntries(Object.entries(JSON.parse(String(metaBuf))).flatMap(([name, d]) => [name, ...(d.aliases?.names || [])].map(a => [`fa-${a}`, { name, unicode: d.unicode, styles: d.free }])));
  const utilityClasses = getUtilityClasses(cssParts.join('\n'));
  const references = getIconReferences(sources, utilityClasses);
  validateIconReferences(references, available);
  const used = new Set(references.map(r => r.name));
  let css = subsetIconCss(cssParts.join('\n'), used);
  for (const font of ['fa-solid-900', 'fa-regular-400', 'fa-brands-400']) {
    css = css.replaceAll(`url(../webfonts/${font}.woff2)`, `url(data:font/woff2;base64,${(await download(`webfonts/${font}.woff2`)).toString('base64')})`).replaceAll(`,url(../webfonts/${font}.ttf) format("truetype")`, '');
  }
  if (/\.\.\/webfonts\//.test(css)) throw new Error('Unbundled icon font reference.');
  await Promise.all([
    writeFile(path.join(projectRoot, 'css/icons.css'), css + '\n'),
    writeFile(path.join(projectRoot, 'assets/fontawesome-icons.json'), JSON.stringify({ version: FONT_AWESOME_VERSION, source: `https://github.com/FortAwesome/Font-Awesome/tree/${FONT_AWESOME_VERSION}`, utilityClasses, icons: Object.fromEntries([...used].sort().map(n => [n, available[n]])) }, null, 2) + '\n'),
    writeFile(path.join(projectRoot, 'assets/FONT-AWESOME-LICENSE.txt'), await download('LICENSE.txt'))
  ]);
  console.log(`Bundled Font Awesome Free ${FONT_AWESOME_VERSION}: ${used.size} icons, ${Buffer.byteLength(css)} bytes; fonts embedded for offline use.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await bundleIcons(process.argv[2]);
