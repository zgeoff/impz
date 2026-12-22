import { expect, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import { createStoppableWait } from './create-stoppable-wait';

function setupTest() {
  const settled: string[] = [];

  // a wait of a second impd that runs on, whose end proves the stopped wait had its time
  const running = createStoppableWait();

  return {
    settled,
    track: async (name: string, waited: Promise<void>) => {
      try {
        await waited;

        settled.push(`${name} resolved`);
      } catch (error) {
        settled.push(`${name} rejected: ${String(error)}`);
      }
    },
    waitPast: (durationMs: number) => running.wait(durationMs, new AbortController().signal),
  };
}

test('it ends a wait after its time while impd runs', async () => {
  const ctx = setupTest();
  const waits = createStoppableWait();
  const waiting = waits.wait(1, new AbortController().signal);

  ignoreRejection(
    ctx.track('wait', waiting),
    'the test asserts on the outcome that the tracker records',
  );

  await ctx.waitPast(50);

  expect(ctx.settled).toStrictEqual(['wait resolved']);
});

test('it rejects a wait whose operation aborts', async () => {
  const ctx = setupTest();
  const waits = createStoppableWait();

  const controller = new AbortController();

  const tracked = ctx.track('wait', waits.wait(60_000, controller.signal));

  controller.abort(new Error('cancelled'));

  await tracked;

  expect(ctx.settled).toStrictEqual(['wait rejected: Error: cancelled']);
});

test('it never settles a wait that impd stops, so its loop tries nothing again', async () => {
  const ctx = setupTest();
  const waits = createStoppableWait();
  const waiting = waits.wait(1, new AbortController().signal);

  ignoreRejection(
    ctx.track('wait', waiting),
    'the test asserts on the outcome that the tracker records',
  );

  waits.stop();

  await ctx.waitPast(50);

  expect(ctx.settled).toStrictEqual([]);
});

test('it never settles a wait that starts after impd stops', async () => {
  const ctx = setupTest();
  const waits = createStoppableWait();

  waits.stop();

  const waiting = waits.wait(1, new AbortController().signal);

  ignoreRejection(
    ctx.track('wait', waiting),
    'the test asserts on the outcome that the tracker records',
  );

  await ctx.waitPast(50);

  expect(ctx.settled).toStrictEqual([]);
});

test('it never settles a wait with no signal, such as the poll of a request, that impd stops', async () => {
  const ctx = setupTest();
  const waits = createStoppableWait();
  const waiting = waits.wait(1);

  ignoreRejection(
    ctx.track('wait', waiting),
    'the test asserts on the outcome that the tracker records',
  );

  waits.stop();

  await ctx.waitPast(50);

  expect(ctx.settled).toStrictEqual([]);
});
