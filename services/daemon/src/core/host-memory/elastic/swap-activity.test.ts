import { expect, test } from 'bun:test';
import { createSwapActivity, findSwapIn, findSwappedMib } from './swap-activity';

function setupTest() {
  return {
    activity: createSwapActivity(60_000),
    guest: { pluggedMib: 0, requestedMib: 0, totalMib: 512, availableMib: 300 },
  };
}

test('#findSwappedMib is what the guest wrote to swap less what it read back', () => {
  const ctx = setupTest();

  expect(findSwappedMib({ ...ctx.guest, swapOutMib: 300, swapInMib: 100 })).toBe(200);
});

test('#findSwappedMib is 0 for a guest that read back more than it wrote', () => {
  const ctx = setupTest();

  expect(findSwappedMib({ ...ctx.guest, swapOutMib: 100, swapInMib: 300 })).toBe(0);
});

test('#findSwappedMib finds nothing when the guest sends no swap-out count', () => {
  const ctx = setupTest();

  expect(findSwappedMib({ ...ctx.guest, swapInMib: 300 })).toBeNull();
});

test('#findSwapIn reads the swap-in count', () => {
  const ctx = setupTest();

  expect(findSwapIn({ ...ctx.guest, swapInMib: 12, majorFaults: 99 })).toStrictEqual({
    mib: 12,
    source: 'swap-in',
  });
});

test('#findSwapIn reads major faults as 4 KiB pages when the guest sends no swap-in count', () => {
  const ctx = setupTest();

  expect(findSwapIn({ ...ctx.guest, majorFaults: 256 })).toStrictEqual({
    mib: 1,
    source: 'major-faults',
  });
});

test('#findSwapIn finds nothing when the guest sends neither', () => {
  const ctx = setupTest();

  expect(findSwapIn(ctx.guest)).toBeNull();
});

test('#isHolding holds a guest for the hold time after its swap-in rose', () => {
  const ctx = setupTest();

  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 0 }, 1000);
  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 1 }, 2000);

  expect(ctx.activity.isHolding('dev', 61_999)).toBe(true);
  expect(ctx.activity.isHolding('dev', 62_000)).toBe(false);
});

test('#isHolding does not hold a guest first seen with swap-in already counted', () => {
  const ctx = setupTest();

  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 50 }, 1000);

  expect(ctx.activity.isHolding('dev', 1000)).toBe(false);
});

test('#isHolding does not hold a guest whose count fell, as after a reboot', () => {
  const ctx = setupTest();

  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 5 }, 1000);
  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 6 }, 2000);
  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 0 }, 3000);

  expect(ctx.activity.isHolding('dev', 3000)).toBe(false);
});

test('#forget drops what a guest swapped in', () => {
  const ctx = setupTest();

  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 0 }, 1000);
  ctx.activity.observe('dev', { ...ctx.guest, swapInMib: 1 }, 2000);
  ctx.activity.forget('dev');

  expect(ctx.activity.isHolding('dev', 2000)).toBe(false);
});
