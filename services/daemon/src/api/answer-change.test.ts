import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildStoredEndRefusal } from '../core/errors/build-stored-end-refusal';
import { buildRefused } from '../core/tables/refused';
import { answerChange } from './answer-change';

function setupTest() {
  const clock = createFakeClock({ startMs: 0 });
  const work = Promise.withResolvers<number>();
  const begun = { operationID: 'job', ended: work.promise };
  const show = mock((value: number) => Promise.resolve({ count: value }));
  const showFailure = mock((reason: unknown) => ({ code: String(reason), message: 'It broke.' }));
  const logFailure = mock(() => {});

  return {
    clock,
    work,
    begun,
    show,
    logFailure,
    options: { clock, calledAtMs: 0, showFailure, logFailure },
  };
}

test('it passes a refusal before any work to the caller', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('BUSY', 'Wait a moment.');

  const answer = await answerChange({ ...ctx.options, waitSeconds: 0 }, refusal, ctx.show);

  expect(answer).toBe(refusal);
});

test('it returns the exact projected result when nothing was stored', async () => {
  const ctx = setupTest();

  ctx.work.resolve(3);

  const answer = await answerChange(
    { ...ctx.options, waitSeconds: 0 },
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

  const answer = await answerChange({ ...ctx.options, waitSeconds: 0 }, ctx.begun, ctx.show);

  expect(answer).toStrictEqual({ operationID: 'job', result: null, error: null, state: 'running' });
});

test('it answers with the result of work that is over without a wait', async () => {
  const ctx = setupTest();

  const answer = await answerChange(
    { ...ctx.options, waitSeconds: 0 },
    { operationID: 'job', isOver: true, ended: Promise.resolve(3) },
    ctx.show,
  );

  expect(answer).toStrictEqual({
    operationID: 'job',
    result: { count: 3 },
    error: null,
    state: 'succeeded',
  });
});

test.each([
  ['PARKED', 'parked'],
  ['CANCELLED', 'cancelled'],
  ['DISK_FULL', 'failed'],
] as const)('it maps an ended operation with %s to %s', async (code, state) => {
  const ctx = setupTest();
  const refusal = buildRefused(code, 'Work stopped.');

  const answer = await answerChange<number, { count: number }>(
    { ...ctx.options, waitSeconds: 2 },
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

test('it answers with the failure of work that threw after it was stored', async () => {
  const ctx = setupTest();

  ctx.work.reject('DISK_FULL');

  const answer = await answerChange({ ...ctx.options, waitSeconds: 2 }, ctx.begun, ctx.show);

  expect(answer).toStrictEqual({
    operationID: 'job',
    state: 'failed',
    result: null,
    error: { code: 'DISK_FULL', message: 'It broke.' },
  });
});

test('it logs the failure of stored work that ends after the answer', async () => {
  const ctx = setupTest();

  await answerChange({ ...ctx.options, waitSeconds: 0 }, ctx.begun, ctx.show);

  ctx.work.reject('DISK_FULL');

  await waitFor(() => {
    expect(ctx.logFailure).toHaveBeenCalledExactlyOnceWith('DISK_FULL');
  });
});

test('it throws the error of work that stored nothing', async () => {
  const ctx = setupTest();

  ctx.work.reject('DISK_FULL');

  const answering = answerChange(
    { ...ctx.options, waitSeconds: 2 },
    { ...ctx.begun, operationID: null },
    ctx.show,
  );

  await expect(answering).rejects.toBe('DISK_FULL');
});

test('it throws when impd stops under stored work, which has not failed yet', async () => {
  const ctx = setupTest();

  ctx.work.reject('SERVICE_UNAVAILABLE');

  const answering = answerChange({ ...ctx.options, waitSeconds: 2 }, ctx.begun, ctx.show);

  await expect(answering).rejects.toBe('SERVICE_UNAVAILABLE');
});

test('it refuses the call when stored work answers that impd is stopping', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('SERVICE_UNAVAILABLE', 'impd is stopping');

  const answer = await answerChange<number, { count: number }>(
    { ...ctx.options, waitSeconds: 2 },
    { operationID: 'job', ended: Promise.resolve(refusal) },
    ctx.show,
  );

  expect(answer).toBe(refusal);
});

test('it answers with the failed operation when its row says that impd was stopping', async () => {
  const ctx = setupTest();
  const refusal = buildStoredEndRefusal('SERVICE_UNAVAILABLE', 'impd is stopping');

  const answer = await answerChange<number, { count: number }>(
    { ...ctx.options, waitSeconds: 2 },
    { operationID: 'job', ended: Promise.resolve(refusal) },
    ctx.show,
  );

  expect(answer).toStrictEqual({
    operationID: 'job',
    state: 'failed',
    result: null,
    error: { code: 'SERVICE_UNAVAILABLE', message: 'impd is stopping' },
  });
});

test('it refuses a caller who may no longer see the result', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('NOT_FOUND', 'imp dev not found');

  ctx.work.resolve(4);

  const answer = await answerChange({ ...ctx.options, waitSeconds: 2 }, ctx.begun, () =>
    Promise.resolve(refusal),
  );

  expect(answer).toBe(refusal);
});

test('it returns the result if the operation ends during the wait', async () => {
  const ctx = setupTest();
  const pending = answerChange({ ...ctx.options, waitSeconds: 25 }, ctx.begun, ctx.show);

  ctx.work.resolve(4);

  const answer = await pending;

  expect(answer).toStrictEqual({
    operationID: 'job',
    state: 'succeeded',
    result: { count: 4 },
    error: null,
  });
});

test('it counts the time before the work was stored towards the wait', async () => {
  const ctx = setupTest();

  ctx.clock.advance(20_000);

  const pending = answerChange({ ...ctx.options, waitSeconds: 25 }, ctx.begun, ctx.show);

  ctx.clock.advance(5000);

  const answer = await pending;

  expect(answer).toMatchObject({ state: 'running' });
});

test('it caps a wait at twenty-five seconds without ending the work', async () => {
  const ctx = setupTest();
  const pending = answerChange({ ...ctx.options, waitSeconds: 50 }, ctx.begun, ctx.show);

  ctx.clock.advance(25_000);

  const answer = await pending;

  expect(answer).toMatchObject({ state: 'running' });

  ctx.work.resolve(1);

  const result = await ctx.work.promise;

  expect(result).toBe(1);
});
