import { playInteractionSound } from '../services/interactionSound.js?v=18908';
import { escapeHtml } from '../utils/html.js';

const COLORS = { blaze: ['#ee866f', '#edb19f', '#f9c5a5'], super: ['#dfa837', '#f2c76c', '#f5df9e'], legend: ['#a782d2', '#c6a9e9', '#e2d1f4'] };
let activeCloseCombo;
export const isComboMilestone = combo => { const n = Math.floor(Number(combo) || 0); return n >= 5 && n % 5 === 0; };
export const dismissComboCelebration = () => activeCloseCombo?.(true);

export function comboCelebrationConfig(combo) {
  const count = Math.max(5, Math.floor(Number(combo) || 5));
  const [tier, kicker, sound] = count >= 15 ? ['legend', 'FLOW STATE', 'combo10'] : count >= 10 ? ['super', 'UNSTOPPABLE', 'combo10'] : ['blaze', 'ON A ROLL', 'combo5'];
  return { count, tier, kicker, headline: `${count} in a row!`, sound };
}

function burst(canvas, tier) {
  const ctx = canvas?.getContext('2d');
  if (!ctx || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return () => {};
  const colors = COLORS[tier], started = performance.now();
  const particles = Array.from({ length: tier === 'blaze' ? 12 : 24 }, (_, i) => ({ a: i * 2.39996, r: 42 + (i % 6) * 14, c: colors[i % colors.length], s: 2.5 + (i % 3) * 1.1 }));
  let frame;
  const draw = now => {
    const p = Math.max(0, Math.min(1, (now - started) / 830)), travel = 1 - Math.pow(1 - p, 3);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.globalAlpha = Math.min(1, p * 8, (1 - p) * 3);
    for (const { a, r, c, s } of particles) {
      ctx.save(); ctx.translate(canvas.width / 2 + Math.cos(a) * r * travel, canvas.height / 2 + Math.sin(a) * r * travel + 20 * p ** 2);
      ctx.rotate(a + travel * 3); ctx.fillStyle = c; ctx.fillRect(-s, -s / 2, s * 2, s); ctx.restore();
    }
    if (p < 1) frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(frame);
}

export function renderComboCelebrationMarkup(combo) {
  const { count, tier, kicker, headline } = comboCelebrationConfig(combo);
  return `<canvas class="combo-celebration-canvas" width="248" height="210" aria-hidden="true"></canvas><div class="combo-celebration-shell is-${tier}" data-combo="${count}"><img class="combo-mascot-img" src="assets/keepvocab-sprig-celebrate.webp" alt="" width="64" height="64"><div class="combo-copy" role="status" aria-live="polite"><span class="combo-kicker"><i class="fa-solid ${tier === 'legend' ? 'fa-wand-magic-sparkles' : 'fa-fire'}" aria-hidden="true"></i> ${escapeHtml(kicker)}</span><strong class="combo-headline">${escapeHtml(headline)}</strong></div><button type="button" class="combo-continue-cta" id="btn-combo-celebration-continue" aria-label="Dismiss combo celebration"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>`;
}

export function showComboCelebration(combo, doc = globalThis.document) {
  if (!isComboMilestone(combo)) return null;
  const { count, tier, sound } = comboCelebrationConfig(combo);
  playInteractionSound(sound);
  if (!doc?.body) return { combo: count, tier, close: () => {} };
  dismissComboCelebration();
  const layer = Object.assign(doc.createElement('div'), { id: 'combo-celebration-layer', className: `combo-celebration-layer is-${tier}`, innerHTML: renderComboCelebrationMarkup(count) });
  doc.body.appendChild(layer);
  const stopBurst = burst(layer.querySelector('canvas'), tier), reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches, dismiss = layer.querySelector('button');
  let closed = false, timer;
  const close = (immediate = false) => {
    if (closed) return;
    closed = true; clearTimeout(timer); stopBurst();
    if (activeCloseCombo === close) activeCloseCombo = null;
    if (immediate || reduced) layer.remove(); else { layer.classList.add('is-leaving'); setTimeout(() => layer.remove(), 220); }
  };
  timer = setTimeout(close, 2000);
  dismiss.addEventListener('click', () => close());
  dismiss.addEventListener('focus', () => clearTimeout(timer));
  dismiss.addEventListener('blur', () => { if (!closed) timer = setTimeout(close, 400); });
  activeCloseCombo = close;
  return { combo: count, tier, layer, close };
}
