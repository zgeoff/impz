import { expect, mock, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildRefused } from '../core/tables/refused';
import { answerChange } from './answer-change';

function setupTest() {
  const clock = createFakeClock({ startMs: 0 });
  const work = Promise.withResolvers<number>();
  const begun = { operationID: 'job', ended: work.promise };
  const show = mock((value: number) => Promise.resolve({ count: value }));

  return { clock, work, begun, show };
}

test('it passes a refusal before any work to the caller', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('BUSY', 'Wait a moment.');

  const answer = await answerChange({ clock: ctx.clock, waitSeconds: 0 }, refusal, ctx.show);

  expect(answer).toBe(refusal);
});

test('it returns the exact projected result when nothing was stored', async () => {
  const ctx = setupTest();

  ctx.work.resolve(3);

  const answer = await answerChange(
    { clock: ctx.clock, waitSeconds: 0 },
    { ...ctx.begun, operationID: null },
    ctx.show,
  );

  expect(answer).toStrictEqual({
    operationID: null,
    result: { count: 3 },
    error: null,
    state: 'succeeded',
  });
});

test('it reports a pending operation immediately without a wait', async () => {
  const ctx = setupTest();

  const answer = await answerChange({ clock: ctx.clock, waitSeconds: 0 }, ctx.begun, ctx.show);

  expect(answer).toStrictEqual({ operationID: 'job', result: null, error: null, state: 'running' });
});

test.each([
  ['PARKED', 'parked'],
  ['CANCELLED', 'cancelled'],
  ['DISK_FULL', 'failed'],
] as const)('it maps an ended operation with %s to %s', async (code, state) => {
  const ctx = setupTest();
  const refusal = buildRefused(code, 'Work stopped.');

  const answer = await answerChange<number, { count: number }>(
    { clock: ctx.clock, waitSeconds: 2 },
    { operationID: 'job', ended: Promise.resolve(refusal) },
    ctx.show,
  );

  expect(answer).toStrictEqual({
    operationID: 'job',
    result: null,
    error: { code, message: 'Work stopped.' },
    state,
  });
});

test('it returns the result if the operation ends during the wait', async () => {
  const ctx = setupTest();
  const pending = answerChange({ clock: ctx.clock, waitSeconds: 25 }, ctx.begun, ctx.show);

  ctx.work.resolve(4);

  const answer = await pending;

  expect(answer).toStrictEqual({
    operationID: 'job',
    state: 'succeeded',
    result: { count: 4 },
    error: null,
  });
});

test('it caps a wait at twenty-five seconds without ending the work', async () => {
  const ctx = setupTest();
  const pending = answerChange({ clock: ctx.clock, waitSeconds: 50 }, ctx.begun, ctx.show);

  ctx.clock.advance(25_000);

  const answer = await pending;

  expect(answer).toMatchObject({ state: 'running' });

  ctx.work.resolve(1);

  const result = await ctx.work.promise;

  expect(result).toBe(1);
});
