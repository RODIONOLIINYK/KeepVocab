const KEYBOARD_SHRINK_PX = 120, MOBILE_WIDTH_PX = 720, WIDTH_RESET_PX = 80;
const NON_TEXT = new Set('button checkbox color file hidden image radio range reset submit'.split(' '));
const pos = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;

export function deriveMobileViewportState({ layoutWidth, layoutHeight, viewportHeight, viewportTop = 0, viewportScale = 1, baselineHeight = layoutHeight, editableFocused = false, coarsePointer = false } = {}) {
  const visualHeight = pos(viewportHeight) || pos(layoutHeight);
  const visualTop = Number.isFinite(Number(viewportTop)) ? Math.max(0, Number(viewportTop)) : 0;
  const width = pos(layoutWidth), mobile = width > 0 && (width <= MOBILE_WIDTH_PX || (coarsePointer && pos(layoutHeight) <= MOBILE_WIDTH_PX));
  const keyboardOpen = Boolean(editableFocused && mobile && visualHeight && Math.abs((pos(viewportScale) || 1) - 1) < 0.05 && Math.max(pos(layoutHeight), pos(baselineHeight)) - visualHeight >= KEYBOARD_SHRINK_PX);
  return { keyboardOpen, visualHeight, visualTop };
}

const editable = el => Boolean(el && !el.disabled && !el.readOnly && (String(el.tagName || '').toLowerCase() === 'textarea' || el.isContentEditable || (String(el.tagName || '').toLowerCase() === 'input' && !NON_TEXT.has(String(el.type || 'text').toLowerCase()))));

export function setupMobileViewport({ window: win = globalThis.window, document: doc = globalThis.document } = {}) {
  const vp = win?.visualViewport, style = doc?.documentElement?.style, classes = doc?.body?.classList;
  if (!vp?.addEventListener || !style || !classes) return () => {};
  const measure = () => ({
    layoutWidth: pos(doc.documentElement.clientWidth) || pos(win.innerWidth),
    layoutHeight: pos(win.innerHeight) || pos(doc.documentElement.clientHeight),
    viewportHeight: pos(vp.height), viewportTop: vp.offsetTop, viewportScale: vp.scale,
    coarsePointer: Boolean(win.matchMedia?.('(pointer: coarse)')?.matches)
  });
  const init = measure(), orig = [style.getPropertyValue('--visual-viewport-height'), style.getPropertyValue('--visual-viewport-top'), classes.contains('keyboard-open')];
  let baseline = Math.max(init.layoutHeight, init.viewportHeight), prevW = init.layoutWidth;
  let focused = editable(doc.activeElement), wasOpen = false, disposed = false, rev = 0;

  function update() {
    if (disposed) return;
    const d = measure(), hasFocus = editable(doc.activeElement), rotated = Math.abs(d.layoutWidth - prevW) >= WIDTH_RESET_PX;
    if (rotated || (!hasFocus && !focused)) {
      baseline = Math.max(d.layoutHeight, d.viewportHeight);
      if (rotated && hasFocus && wasOpen && d.coarsePointer) baseline = Math.max(baseline, prevW);
    }
    if (hasFocus && !focused) baseline = Math.max(baseline, d.layoutHeight, d.viewportHeight);
    const s = deriveMobileViewportState({ ...d, baselineHeight: baseline, editableFocused: hasFocus });
    style.setProperty('--visual-viewport-height', `${s.visualHeight}px`);
    style.setProperty('--visual-viewport-top', `${s.visualTop}px`);
    classes.toggle('keyboard-open', s.keyboardOpen);
    wasOpen = s.keyboardOpen; prevW = d.layoutWidth; focused = hasFocus;
  }

  const bindings = [
    [vp, 'resize', update], [vp, 'scroll', update], [win, 'resize', update], [win, 'orientationchange', update],
    [doc, 'focusin', () => { rev += 1; update(); }],
    [doc, 'focusout', () => { const r = ++rev; Promise.resolve().then(() => { if (r === rev) update(); }); }]
  ];
  bindings.forEach(([t, e, fn]) => t.addEventListener(e, fn));
  update();
  return () => {
    disposed = true;
    bindings.forEach(([t, e, fn]) => t.removeEventListener(e, fn));
    orig[0] ? style.setProperty('--visual-viewport-height', orig[0]) : style.removeProperty('--visual-viewport-height');
    orig[1] ? style.setProperty('--visual-viewport-top', orig[1]) : style.removeProperty('--visual-viewport-top');
    classes.toggle('keyboard-open', orig[2]);
  };
}
