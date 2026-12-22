import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { awaitWhileAdvancing } from './await-while-advancing';

test('it returns what the work returns once an advance fires its timer', async () => {
  const clock = createFakeClock();

  const work = (async () => {
    await clock.sleep(500);
    await clock.sleep(500);

    return 'done';
  })();

  const result = await awaitWhileAdvancing(work, () => {
    clock.advance(500);
  });

  expect(result).toBe('done');
});

test('it throws what the work throws', async () => {
  const clock = createFakeClock();

  const work = (async () => {
    await clock.sleep(500);

    throw new Error('gave up');
  })();

  const waiting = awaitWhileAdvancing(work, () => {
    clock.advance(500);
  });

  await expect(waiting).rejects.toThrow('gave up');
});

test('it throws once its timeout passes before the work settles', async () => {
  const clock = createFakeClock();
  const work = clock.sleep(60_000);

  const waiting = awaitWhileAdvancing(
    work,
    () => {
      clock.advance(1);
    },
    { timeoutMs: 50 },
  );

  await expect(waiting).rejects.toThrow('timed out');
});
