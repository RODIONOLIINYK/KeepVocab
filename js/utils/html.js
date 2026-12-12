export const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
export const safeDownloadName = v => String(v || 'vocabulary').replace(/[^a-z0-9._-]+/gi, '_');

export function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null) continue;
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.includes('-') || k === 'role' || k === 'for') node.setAttribute(k, String(v));
    else node[k] = v;
  }
  const flat = children.flat().filter(c => c != null && c !== false);
  if (flat.length) node.append(...flat);
  return node;
}

export const on = (root, sel, ev, fn) => root?.querySelector(sel)?.addEventListener(ev, fn);
export const onAll = (root, sel, ev, fn) => root?.querySelectorAll(sel).forEach(n => n.addEventListener(ev, e => fn(n, e)));
export function downloadFile(filename, text, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
