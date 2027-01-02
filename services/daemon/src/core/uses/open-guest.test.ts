import { expect, mock, test } from 'bun:test';
import { buildRefused } from '../tables/refused';
import { openGuest } from './open-guest';

function setupTest() {
  const observe = { isFree: mock(() => true), end: mock(() => {}) };
  const use = { bind: mock<(vmId: string | null) => void>(() => {}), end: mock(() => {}) };

  return { observe, use, stamp: mock(() => {}) };
}

test('it wakes an imp whose forced sleep ended while its row was read', async () => {
  const ctx = setupTest();
  const stale = { state: 'running', vmId: 'former' };
  const current = { state: 'running', vmId: 'restored' };

  const guest = await openGuest({
    mode: 'wake',
    reserve: () => ctx.use,
    observe: () => ctx.observe,
    read: () => {
      ctx.observe.isFree.mockReturnValue(false);

      return Promise.resolve({ imp: stale, isRunning: true });
    },
    stamp: ctx.stamp,
    takeTurn: (bind) => {
      bind(current);

      return Promise.resolve({ imp: current, wokeMs: 42 });
    },
  });

  expect(guest).toMatchObject({ imp: current, wokeMs: 42, available: true });
  expect(ctx.use.bind).toHaveBeenCalledExactlyOnceWith(current.vmId);
  expect(ctx.stamp).toHaveBeenCalledTimes(1);
  expect(ctx.observe.end).toHaveBeenCalledTimes(1);
});

test('it writes no activity when a forced stop overtakes the read and the wait fails', async () => {
  const ctx = setupTest();
  const stale = { state: 'running', vmId: 'former' };

  const opening = openGuest({
    mode: 'wait',
    reserve: () => ctx.use,
    observe: () => ctx.observe,
    read: () => {
      ctx.observe.isFree.mockReturnValue(false);

      return Promise.resolve({ imp: stale, isRunning: true });
    },
    stamp: ctx.stamp,
    takeTurn: () => Promise.reject(new Error('guest has stopped')),
  });

  await expect(opening).rejects.toThrow('guest has stopped');

  expect(ctx.use.bind).not.toHaveBeenCalled();
  expect(ctx.stamp).not.toHaveBeenCalled();
  expect(ctx.use.end).toHaveBeenCalledTimes(1);
  expect(ctx.observe.end).toHaveBeenCalledTimes(1);
});

test('it ends the use of an imp whose read refuses, and hands the refusal back', async () => {
  const ctx = setupTest();
  const refusal = buildRefused('NOT_FOUND', 'there is no imp "dev"');

  const answer = await openGuest({
    mode: 'wake',
    reserve: () => ctx.use,
    observe: () => ctx.observe,
    read: () => Promise.resolve(refusal),
    stamp: ctx.stamp,
    takeTurn: () => Promise.reject(new Error('unexpected wait')),
  });

  expect(answer).toBe(refusal);
  expect(ctx.stamp).not.toHaveBeenCalled();
  expect(ctx.use.end).toHaveBeenCalledTimes(1);
  expect(ctx.observe.end).toHaveBeenCalledTimes(1);
});

test('it opens a running imp while no turn is taken, and waits for nothing', async () => {
  const ctx = setupTest();
  const row = { vmId: 'current' };
  const takeTurn = mock(() => Promise.reject(new Error('unexpected wait')));

  const guest = await openGuest({
    mode: 'wake',
    reserve: () => ctx.use,
    observe: () => ctx.observe,
    read: () => Promise.resolve({ imp: row, isRunning: true }),
    stamp: ctx.stamp,
    takeTurn,
  });

  expect(guest).toMatchObject({ imp: row, wokeMs: null, available: true });
  expect(ctx.use.bind).toHaveBeenCalledExactlyOnceWith(row.vmId);
  expect(takeTurn).not.toHaveBeenCalled();
});
