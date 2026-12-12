import { driveSync } from './driveSync.js?v=18908';
import { FSRS_CHANNELS, normalizeFsrsConfig, readFsrsConfig, replayWordFsrsHistory } from './srsEngine.js?v=18908';
import { optimizeFsrsChannel, reviewDatasetFingerprint, MIN_TRAINING_REVIEWS, MIN_TRAINING_WORDS } from './fsrsOptimizer.js';
import { sourceDefinitionFingerprint } from './learningDefinitions.js?v=18908';
import { indexReviewEvents, reviewEventsForWord } from './reviewHistory.js';

const ATTEMPT_KEY = 'keepvocab_fsrs_training_attempt_v1', listeners = new Set(), scheduled = new WeakMap();
let active, phase = 'idle', message = '';
const readAttempt = p => { try { return JSON.parse(p.storage?.getItem(ATTEMPT_KEY) || '{}'); } catch { return {}; } };
const emit = (p = driveSync) => { for (const fn of listeners) fn(getFsrsLearningStatus(p)); };

export const subscribeFsrsLearning = fn => { listeners.add(fn); return () => listeners.delete(fn); };
export const getFsrsLearningStatus = (p = driveSync) => ({ phase, message, config: readFsrsConfig(p.getSettings()), minimumReviews: MIN_TRAINING_REVIEWS, minimumWords: MIN_TRAINING_WORDS, lastAttempt: readAttempt(p), historyWarning: p.reviewHistory?.error || '' });
export function saveFsrsPreferences(patch, p = driveSync) {
  const config = normalizeFsrsConfig({ ...readFsrsConfig(p.getSettings()), ...patch, updatedAt: new Date().toISOString() });
  p.updateSettings({ fsrs: config }); emit(p); return config;
}

function trainWorker(events, models, p) {
  if (typeof Worker === 'undefined') return Promise.resolve(Object.fromEntries(FSRS_CHANNELS.map(ch => [ch, optimizeFsrsChannel(events, ch, models[ch])])));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../ml/fsrsTrainer.worker.js', import.meta.url), { type: 'module' });
    const fail = msg => { finish(); reject(new Error(msg)); };
    const finish = () => { clearTimeout(timer); worker.terminate(); };
    const timer = setTimeout(() => fail('Memory training took too long. Current parameters were retained.'), 60000);
    worker.onmessage = ({ data }) => {
      if (data.progress) { message = `Fitting ${data.progress.channel} memory parameters (${data.progress.pass}/${data.progress.total})…`; emit(p); return; }
      finish(); data.error ? reject(new Error(data.error)) : resolve(data.results);
    };
    worker.onmessageerror = worker.onerror = () => fail('Memory training could not finish. Current parameters were retained.');
    try { worker.postMessage({ events, models }); } catch (err) { finish(); reject(err); }
  });
}

export async function trainPersonalScheduler(p = driveSync, { force = false } = {}) {
  if (active) return active;
  return (active = (async () => {
    const events = await p.getReviewEvents(), last = readAttempt(p), fingerprint = reviewDatasetFingerprint(events);
    if (last.fingerprint === fingerprint) { message = 'No new review history to fit.'; emit(p); return last; }
    if (!force && (events.length < MIN_TRAINING_REVIEWS || events.length - (last.totalEvents || 0) < 100)) return null;
    phase = 'training'; message = 'Checking dated review history and fitting FSRS-6 locally…'; emit(p);
    try {
      const config = readFsrsConfig(p.getSettings()), results = await trainWorker(events, config.models, p), latest = readFsrsConfig(p.getSettings());
      let accepted = 0;
      for (const [ch, r] of Object.entries(results)) if (r.accepted && (latest.models[ch]?.revision || 0) === (config.models[ch]?.revision || 0)) { latest.models[ch] = r.model; accepted += 1; }
      if (accepted) {
        p.updateSettings({ fsrs: latest });
        const grouped = indexReviewEvents(await p.getReviewEvents());
        p.saveWords(p.getWords().map(w => replayWordFsrsHistory(w, reviewEventsForWord(w, grouped), latest, { preserveDue: true, sourceFingerprint: sourceDefinitionFingerprint(w) })));
      }
      const summary = { attemptedAt: new Date().toISOString(), fingerprint, totalEvents: events.length, accepted, results };
      p.storage?.setItem(ATTEMPT_KEY, JSON.stringify(summary));
      phase = 'idle'; message = accepted ? 'Personal memory parameters passed chronological validation and are active.' : results.recall?.reason || 'Current memory parameters were retained.';
      emit(p); return summary;
    } catch (err) { phase = 'error'; message = err.message; emit(p); throw err; }
  })().finally(() => { active = null; }));
}

export function requestSchedulerTraining(p = driveSync) {
  if (!readFsrsConfig(p.getSettings()).automaticTraining) return;
  clearTimeout(scheduled.get(p));
  const timer = setTimeout(() => { scheduled.delete(p); void trainPersonalScheduler(p).catch(() => {}); }, 30000);
  timer.unref?.(); scheduled.set(p, timer);
}
