import { expect, test } from 'bun:test';
import { pickEvictedImage } from './pick-evicted-image';

test('it picks the image used longest ago', () => {
  const picked = pickEvictedImage({
    images: [
      { id: 'a', names: ['newer'], sizeBytes: 1, lastUsedAt: 5 * 3_600_000 },
      { id: 'b', names: ['older'], sizeBytes: 1, lastUsedAt: 2 * 3_600_000 },
    ],
    keptNames: new Set(),
    now: 10 * 3_600_000,
  });

  expect(picked?.id).toBe('b');
});

test('it breaks a tie in last use by name', () => {
  const picked = pickEvictedImage({
    images: [
      { id: 'a', names: ['beta'], sizeBytes: 1, lastUsedAt: 3_600_000 },
      { id: 'b', names: ['alpha'], sizeBytes: 1, lastUsedAt: 3_600_000 },
    ],
    keptNames: new Set(),
    now: 10 * 3_600_000,
  });

  expect(picked?.id).toBe('b');
});

test('it picks no image that an hour has not passed since use of', () => {
  const picked = pickEvictedImage({
    images: [{ id: 'a', names: ['fresh'], sizeBytes: 1, lastUsedAt: 10 * 3_600_000 - 1 }],
    keptNames: new Set(),
    now: 10 * 3_600_000,
  });

  expect(picked).toBeNull();
});

test('it picks no image with a name that impd keeps', () => {
  const picked = pickEvictedImage({
    images: [
      { id: 'a', names: ['ubuntu', 'other'], sizeBytes: 1, lastUsedAt: 0 },
      { id: 'b', names: ['spare'], sizeBytes: 1, lastUsedAt: 3_600_000 },
    ],
    keptNames: new Set(['ubuntu']),
    now: 10 * 3_600_000,
  });

  expect(picked?.id).toBe('b');
});
