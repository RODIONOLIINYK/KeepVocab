const PROFILES = {
  tap: [[520, 0.055, 0.11, 'sine']],
  success: [[523.25, 0.075, 0.14, 'sine'], [659.25, 0.09, 0.17, 'sine', 0.065], [783.99, 0.12, 0.18, 'sine', 0.14]],
  correct: [[659.25, 0.065, 0.16, 'sine'], [880, 0.11, 0.2, 'sine', 0.055]],
  wrong: [[246.94, 0.075, 0.13, 'triangle'], [196, 0.12, 0.14, 'triangle', 0.06]],
  error: [[311.13, 0.09, 0.15, 'triangle'], [233.08, 0.13, 0.16, 'triangle', 0.075]],
  streak: [[392, 0.09, 0.14, 'triangle'], [523.25, 0.09, 0.16, 'triangle', 0.08], [659.25, 0.11, 0.18, 'sine', 0.16], [783.99, 0.12, 0.19, 'sine', 0.25], [1046.5, 0.28, 0.18, 'sine', 0.35], [1318.5, 0.34, 0.14, 'sine', 0.44]],
  levelup: [[523.25, 0.08, 0.15, 'sine'], [659.25, 0.08, 0.16, 'sine', 0.075], [783.99, 0.09, 0.17, 'sine', 0.15], [1046.5, 0.24, 0.18, 'sine', 0.23]],
  combo5: [[523.25, 0.075, 0.15, 'triangle'], [659.25, 0.08, 0.17, 'sine', 0.065], [783.99, 0.09, 0.18, 'sine', 0.13], [1046.5, 0.22, 0.2, 'sine', 0.2]],
  combo10: [[587.33, 0.07, 0.15, 'triangle'], [739.99, 0.075, 0.16, 'sine', 0.06], [880, 0.085, 0.18, 'sine', 0.12], [1174.66, 0.11, 0.19, 'sine', 0.185], [1479.98, 0.28, 0.18, 'sine', 0.26]]
};
const COMBO_SEMITONES = [0, 2, 4, 7, 9, 12];
let audioContext = null, enabledProvider = () => true;

export const setInteractionSoundEnabledProvider = fn => { enabledProvider = typeof fn === 'function' ? fn : () => true; };
export const getInteractionSoundProfile = (kind = 'tap') => (PROFILES[kind] || PROFILES.tap)
  .map(([frequency, duration, volume, type, delay]) => ({ frequency, duration, volume, type, ...(delay != null ? { delay } : {}) }));

export function playInteractionSound(kind = 'tap', options = {}) {
  if (!enabledProvider()) return false;
  playInteractionHaptic(kind);
  const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctor) return false;
  if (!audioContext) audioContext = new Ctor();
  if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  const combo = kind === 'correct' ? Math.max(1, Math.min(COMBO_SEMITONES.length, Math.floor(Number(options?.combo) || 1))) : 1;
  const pitch = combo > 1 ? Math.pow(2, COMBO_SEMITONES[combo - 1] / 12) : 1, start = audioContext.currentTime + 0.005;
  for (const t of getInteractionSoundProfile(kind)) {
    const t0 = start + Number(t.delay || 0), osc = audioContext.createOscillator(), g = audioContext.createGain();
    osc.type = t.type; osc.frequency.setValueAtTime(t.frequency * pitch, t0);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(t.volume, t0 + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t0 + t.duration);
    osc.connect(g); g.connect(audioContext.destination); osc.start(t0); osc.stop(t0 + t.duration + 0.02);
  }
  return true;
}

export function playInteractionHaptic(kind = 'tap') {
  const h = globalThis.Capacitor?.Plugins?.Haptics;
  if (!h) return false;
  try {
    if (['correct', 'success', 'streak', 'levelup', 'combo5', 'combo10'].includes(kind) && h.notification) h.notification({ type: 'SUCCESS' }).catch?.(() => {});
    else if (['wrong', 'error'].includes(kind) && h.notification) h.notification({ type: 'WARNING' }).catch?.(() => {});
    else h.impact?.({ style: 'LIGHT' }).catch?.(() => {});
    return true;
  } catch { return false; }
}

export function setupButtonSounds(root = document) {
  root.addEventListener('pointerdown', e => {
    const el = e.target.closest('button, a[href]');
    if (!el || el.matches(':disabled, [data-sound="none"]') || el.closest('.audio-btn-circle') || el.id === 'btn-toggle-speech-speed') return;
    playInteractionSound(el.dataset.sound || 'tap');
  });
}
