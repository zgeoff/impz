import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { readShares } from '../../platform/process/read-shares';
import { buildHostAnswers } from './build-host-answers';
import type { ReadShares } from './types';

function setupTest() {
  const clock = createFakeClock();
  const read: ReadShares = (shares) => readShares(clock, shares);

  return { clock, readShares: read };
}

test('it gives the healthy host sections while DNS hangs and hardware fails', async () => {
  const ctx = setupTest();

  const answers = buildHostAnswers(
    [
      { name: 'https', readHostInfo: () => new Promise(() => {}) },
      { name: 'host', readHostInfo: () => Promise.reject(new Error('no hardware')) },
      { name: 'egress', readHostInfo: () => Promise.resolve({ isEnforced: false }) },
    ],
    ctx.readShares,
  );

  const waiting = answers.readInfo({ rebootReason: () => Promise.resolve(null) });

  await waitFor(() => {
    expect(ctx.clock.countPending()).toBe(1);
  });

  ctx.clock.advance(2000);

  const answer = await waiting;

  expect(answer).toStrictEqual({
    egress: { isEnforced: false },
    rebootReason: null,
    missing: ['https', 'host'],
  });
});

test('it keeps a disabled flag without measuring the host', () => {
  const ctx = setupTest();
  const reads: string[] = [];

  const answers = buildHostAnswers(
    [
      {
        name: 'host',
        flags: { baskets: false },
        readHostInfo: () => {
          reads.push('host');

          return Promise.resolve(null);
        },
      },
    ],
    ctx.readShares,
    { host: { flags: { baskets: 'has no baskets' } } },
  );

  expect({ flags: answers.flags, reads }).toStrictEqual({ flags: { baskets: false }, reads: [] });
});

test('it rejects two owners of one flag at startup', () => {
  const ctx = setupTest();

  expect(() =>
    buildHostAnswers(
      [
        { name: 'first', flags: { baskets: true } },
        { name: 'second', flags: { baskets: false } },
      ],
      ctx.readShares,
      {
        first: { flags: { baskets: 'has no baskets' } },
        second: { flags: { baskets: 'has no baskets' } },
      },
    ),
  ).toThrow('Duplicate flag: baskets');
});

test.each([
  'missing',
  'features',
  'storage',
  'unknown',
  'guestArch',
  'guest',
  'ramPriorityKeptMib',
  'ramSleepingMib',
  'ramPrioritySleepingMib',
])('it refuses a host reader for %s', (name) => {
  const ctx = setupTest();

  expect(() =>
    buildHostAnswers([{ name, readHostInfo: () => Promise.resolve({}) }], ctx.readShares),
  ).toThrow('Unknown or reserved host section');
});

test('it refuses a declared flag without a value', () => {
  const ctx = setupTest();

  expect(() =>
    buildHostAnswers([{ name: 'cart' }], ctx.readShares, {
      cart: { flags: { baskets: 'has no baskets' } },
    }),
  ).toThrow('Missing flag: baskets from cart');
});

test('it refuses another part’s flag', () => {
  const ctx = setupTest();

  expect(() =>
    buildHostAnswers([{ name: 'checkout', flags: { baskets: true } }], ctx.readShares, {
      cart: { flags: { baskets: 'has no baskets' } },
    }),
  ).toThrow('Unknown flag: baskets from checkout');
});
