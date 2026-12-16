import { expect, test } from 'bun:test';
import type { MoveSource } from '../../vm/storage/storage-backend';
import { closeMoveSource } from './close-move-source';

function setupTest(failures: number) {
  const closes = { count: 0 };

  const source: MoveSource = {
    checkpointPaths: [],
    close: () => {
      closes.count += 1;

      return closes.count > failures
        ? Promise.resolve()
        : Promise.reject(new Error('the clone is busy'));
    },
  };

  return { source, closes };
}

test.each([
  { failures: 0, closes: 1 },
  { failures: 1, closes: 2 },
  { failures: 2, closes: 3 },
])('it closes a source after $failures failed closes', async (row) => {
  const ctx = setupTest(row.failures);

  await closeMoveSource(ctx.source, 'imp-one');

  expect(ctx.closes.count).toBe(row.closes);
});

test('it stops after three failed closes, and leaves the source to the next start', async () => {
  const ctx = setupTest(5);

  await closeMoveSource(ctx.source, 'imp-one');

  expect(ctx.closes.count).toBe(3);
});
