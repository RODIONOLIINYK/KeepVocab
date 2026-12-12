export function updateAnimatedLayout(root, update, { selector, keys, preserveAnchor = true } = {}) {
  const layout = () => [...(root.querySelectorAll?.(selector) || [])].map(node => ({ node, rect: node.getBoundingClientRect?.() })).filter(i => i.rect?.height).map(i => ({ ...i, keys: keys(i.node) }));
  const before = layout(), scrollers = [], match = (a, b) => a.keys.some(k => b.keys.includes(k));
  for (let n = root; n; n = n.parentElement) {
    if (n.scrollHeight > n.clientHeight && n !== globalThis.document?.scrollingElement && /auto|scroll/.test(globalThis.getComputedStyle?.(n)?.overflowY || '')) scrollers.push({ node: n, top: n.scrollTop, rect: n.getBoundingClientRect() });
  }
  const top = Math.max(0, ...scrollers.map(({ node, rect }) => rect.top + (parseFloat(globalThis.getComputedStyle(node).scrollPaddingTop) || 0)));
  const bottom = Math.min(globalThis.innerHeight || Infinity, ...scrollers.map(({ rect }) => rect.bottom));
  const anchor = preserveAnchor && before.find(i => i.rect.bottom > top && i.rect.top < bottom);
  update();
  scrollers.forEach(({ node, top: t }) => { node.scrollTop = t; });
  let after = layout(), rep = anchor && after.find(i => match(anchor, i));
  if (rep) {
    const delta = rep.rect.top - anchor.rect.top;
    if (scrollers[0]) scrollers[0].node.scrollTop += delta; else if (delta) globalThis.scrollBy?.(0, delta);
    after = layout();
  }
  if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  for (const item of after) {
    const old = before.find(o => match(o, item));
    if (!old) { item.node.animate?.([{ opacity: .25 }, { opacity: 1 }], { duration: 220 }); continue; }
    const x = old.rect.left - item.rect.left, y = old.rect.top - item.rect.top;
    if (x || y) item.node.animate?.([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' }], { duration: 320, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }
  for (const old of before) {
    const target = after.find(i => match(old, i));
    if (!target || before.find(i => match(i, target)) === old || old.rect.bottom < top || old.rect.top > bottom || after.some(i => i.keys.length === old.keys.length && i.keys.every(k => old.keys.includes(k)))) continue;
    const ghost = old.node.cloneNode?.(true);
    if (!ghost || !globalThis.document?.body || !ghost.animate) continue;
    ghost.removeAttribute('id'); ghost.setAttribute('aria-hidden', 'true'); ghost.inert = true;
    Object.assign(ghost.style, { position: 'fixed', left: `${old.rect.left}px`, top: `${old.rect.top}px`, width: `${old.rect.width}px`, height: `${old.rect.height}px`, margin: '0', pointerEvents: 'none', zIndex: '10000' });
    document.body.appendChild(ghost);
    ghost.animate([{ opacity: .65, transform: 'translate(0, 0) scale(1)' }, { opacity: 0, transform: `translate(${target.rect.left - old.rect.left}px, ${target.rect.top - old.rect.top}px) scale(.85)` }], { duration: 320, easing: 'ease-out' }).finished.then(() => ghost.remove(), () => ghost.remove());
  }
}
