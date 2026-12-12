export function animateDisclosures(root, selector = 'details[data-motion]') {
  root.querySelectorAll(selector).forEach(details => {
    const summary = details.querySelector('summary'), body = details.querySelector(':scope > .disclosure-body');
    if (details.dataset.motionBound || !summary || !body) return;
    details.dataset.motionBound = 'true';
    let anim = null, expanded = details.open;
    summary.setAttribute('aria-expanded', String(expanded));
    const toggle = open => {
      expanded = open; summary.setAttribute('aria-expanded', String(open)); anim?.cancel(); anim = null;
      if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !body.animate) { details.open = open; body.style.overflow = ''; return; }
      details.open = true;
      const height = `${body.scrollHeight}px`, rest = { height, opacity: 1, transform: 'translateY(0) scale(1)' };
      const frames = open
        ? [{ height: '0px', opacity: 0, transform: 'translateY(-6px) scale(.97)', offset: 0 }, { ...rest, offset: .85 }, { ...rest, offset: 1 }]
        : [rest, { height: '0px', opacity: 0, transform: 'translateY(-4px) scale(.98)' }];
      body.style.overflow = 'hidden';
      const cur = anim = body.animate(frames, { duration: open ? 180 : 120, easing: open ? 'cubic-bezier(.2,.7,.3,1)' : 'cubic-bezier(.4,0,1,1)', fill: 'both' });
      cur.finished.then(() => { if (anim === cur) { details.open = open; anim = null; cur.cancel(); body.style.overflow = ''; } }).catch(() => {});
    };
    summary.addEventListener('click', e => { e.preventDefault(); toggle(!expanded); });
    details.addEventListener('keydown', e => { if (e.key === 'Escape' && expanded) { e.preventDefault(); toggle(false); summary.focus(); } });
  });
}
