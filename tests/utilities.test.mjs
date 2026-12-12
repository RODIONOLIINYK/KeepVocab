import test from 'node:test';
import assert from 'node:assert/strict';
import { getNextStudyDayStart, getStudyDayStart, localDateKey, studyDayKey } from '../js/utils/dates.js';
import { evaluateDailyStudyPlan } from '../js/services/wordSelection.js';
import { completedExercisesToday } from '../js/services/learningStats.js';
import { clearImageSelectionPatch, imageSelectionPatch, imageUrlsForWords } from '../js/services/imageSearch.js';
import { shuffleItems } from '../js/utils/collections.js';
import { navigateTo } from '../js/utils/navigation.js';
import { base64ToBytes, blobToBase64, bytesToBase64 } from '../js/utils/base64.js';
import { MemoryStorage } from '../js/services/driveSync.js';
import { cacheEntryIsFresh, readObjectCache, writeRecentObjectCache } from '../js/utils/storageCache.js';

test('study dates: midnight boundary, Vilnius DST 8 AM study days, localDateKey, and daily progress', () => {
  const jan = new Date(2026, 9, 10, 1, 30);
  assert.deepEqual([getStudyDayStart(jan, 0).getHours(), getNextStudyDayStart(jan, 0).getHours(), studyDayKey(jan, 0)], [0, 0, '2026-10-10']);

  const prevTz = process.env.TZ;
  process.env.TZ = 'Europe/Vilnius';
  try {
    for (const [month, day, hours] of [[2, 27, 23], [9, 23, 25]]) {
      const now = new Date(2026, month, day, 12), tom = getNextStudyDayStart(now), next = getNextStudyDayStart(tom);
      assert.deepEqual([(next - tom) / 3600000, tom.getHours(), next.getHours()], [hours, 8, 8]);
      const mk = (id, due) => ({ id, word: id, definition: 'Meaning.', createdAt: new Date(2026, month, day - 2, 12).toISOString(), nextReviewDate: due.toISOString(), lastReviewedAt: new Date(2026, month, day - 1, 12).toISOString(), srs: { repetitions: 4 } });
      assert.deepEqual(evaluateDailyStudyPlan([mk('in-tomorrow', new Date(next - 1)), mk('after-tomorrow', next)], {}, { now }).reviseTomorrow.map(i => i.id), ['in-tomorrow']);
    }
  } finally { if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz; }

  assert.equal(localDateKey(new Date(2026, 7, 3, 23, 59)), '2026-08-03');
  const aug20 = new Date(2026, 7, 20, 12, 0, 0);
  assert.deepEqual([
    completedExercisesToday({ reviewsDate: '2026-08-20', reviewsToday: 3, learningStats: { sessionHistory: [] } }, aug20),
    completedExercisesToday({ reviewsDate: '2026-08-19', reviewsToday: 9 }, aug20)
  ], [3, 0]);
});

test('navigation, Fisher-Yates shuffle, image patches, base64 roundtrip, and bounded storage cache', async () => {
  const sameLoc = { hash: '#library' }, calls = [];
  navigateTo('library', v => calls.push(v), sameLoc);
  assert.deepEqual([calls, sameLoc.hash], [['library'], '#library']);
  const nextLoc = { hash: '#dashboard' };
  navigateTo('library', v => calls.push(v), nextLoc);
  assert.deepEqual([nextLoc.hash, calls], ['library', ['library']]);

  const values = [1, 2, 3, 4], rand = [0.1, 0.7, 0.2];
  assert.deepEqual([shuffleItems(values, () => rand.shift()), values], [[2, 4, 3, 1], [1, 2, 3, 4]]);

  const image = { url: 'https://images.example/cue.jpg', sourceUrl: 'https://source.example/cue', attribution: 'Example photographer', license: 'Example license' };
  assert.deepEqual(imageSelectionPatch(image, 'fallback concept'), { imageUrl: image.url, imageSourceUrl: image.sourceUrl, imageAttribution: image.attribution, imageLicense: image.license, imageSearchQuery: 'fallback concept' });
  assert.deepEqual(clearImageSelectionPatch(), { imageUrl: '', imageSourceUrl: '', imageAttribution: '', imageLicense: '', imageSearchQuery: '' });
  assert.deepEqual(imageUrlsForWords([{ id: 'current', imageUrl: image.url, imageSourceUrl: image.sourceUrl }, { id: 'other', imageUrl: ' https://images.example/other.jpg ', imageSourceUrl: '' }], { excludeWordId: 'current' }), ['https://images.example/other.jpg']);

  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251), encoded = bytesToBase64(bytes);
  assert.deepEqual(base64ToBytes(encoded), bytes);
  assert.equal(await blobToBase64(new Blob([bytes])), encoded);

  const storage = new MemoryStorage(); storage.setItem('cache', '{broken');
  assert.deepEqual(readObjectCache(storage, 'cache'), {});
  const cache = { old: { cachedAt: 1, data: 'old' }, newest: { cachedAt: 3, data: 'newest' }, middle: { cachedAt: 2, data: 'middle' } };
  assert.equal(writeRecentObjectCache(storage, 'cache', cache, 2), true);
  assert.deepEqual([Object.keys(readObjectCache(storage, 'cache')), cacheEntryIsFresh(cache.newest, 5, 7), cacheEntryIsFresh(cache.old, 5, 7)], [['newest', 'middle'], true, false]);
});
