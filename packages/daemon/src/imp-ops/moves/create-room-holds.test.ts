import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { createRoomHolds } from './create-room-holds';

function setupTest() {
  const budget = createDiskBudget({
    storage: {
      readUsage: () =>
        Promise.resolve({ usedBytes: 90 * 1024 ** 3, availableBytes: 10 * 1024 ** 3 }),
    },
    reserveBytes: 1024 ** 3,
  });

  return { budget, holds: createRoomHolds(budget), readPending: () => budget.readStatus() };
}

test('#reserve keeps the room pending until it is released', async () => {
  const ctx = await setupTest();

  await ctx.holds.reserve('t1', 6 * 1024 ** 3);

  const held = await ctx.readPending();

  ctx.holds.release('t1');

  await waitFor(async () => {
    const released = await ctx.readPending();

    expect(released.pendingBytes).toBe(0);
  });

  expect(held.pendingBytes).toBe(6 * 1024 ** 3);
});

test('#reserve leaves no room for a later writer that needs more than what remains', async () => {
  const ctx = await setupTest();

  await ctx.holds.reserve('t1', 6 * 1024 ** 3);

  const writing = ctx.budget.requireRoom(6 * 1024 ** 3);

  expect(writing).rejects.toMatchObject({ name: 'DiskFullError' });

  await Promise.allSettled([writing]);
});

test('#reserve refuses when the room is not there, and holds nothing', async () => {
  const ctx = await setupTest();

  const reserving = ctx.holds.reserve('t1', 12 * 1024 ** 3);

  expect(reserving).rejects.toMatchObject({ name: 'DiskFullError' });

  await Promise.allSettled([reserving]);

  const status = await ctx.readPending();

  expect({ pending: status.pendingBytes, isHeld: ctx.holds.isHeld('t1') }).toStrictEqual({
    pending: 0,
    isHeld: false,
  });
});

test('#reserve replaces the room that the key held', async () => {
  const ctx = await setupTest();

  await ctx.holds.reserve('t1', 6 * 1024 ** 3);
  await ctx.holds.reserve('t1', 7 * 1024 ** 3);

  const status = await ctx.readPending();

  expect(status.pendingBytes).toBe(7 * 1024 ** 3);
});
