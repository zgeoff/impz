import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildHostAnswers } from './build-host-answers';

test('it gives the healthy host sections while DNS hangs and hardware fails', async () => {
  const clock = createFakeClock();

  const answers = buildHostAnswers(
    [
      { name: 'https', readHostInfo: () => new Promise(() => {}) },
      { name: 'host', readHostInfo: () => Promise.reject(new Error('no hardware')) },
      { name: 'egress', readHostInfo: () => Promise.resolve({ isEnforced: false }) },
    ],
    clock,
  );

  const waiting = answers.readInfo({ rebootReason: () => Promise.resolve(null) });

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
  });

  clock.advance(2000);

  const answer = await waiting;

  expect(answer).toStrictEqual({
    egress: { isEnforced: false },
    rebootReason: null,
    missing: ['https', 'host'],
  });
});

test('it keeps a disabled flag without measuring the host', () => {
  const reads: string[] = [];

  const answers = buildHostAnswers(
    [
      {
        name: 'host',
        flags: { moveSets: false },
        readHostInfo: () => {
          reads.push('host');

          return Promise.resolve(null);
        },
      },
    ],
    createFakeClock(),
  );

  expect({ flags: answers.flags, reads }).toStrictEqual({ flags: { moveSets: false }, reads: [] });
});

test('it rejects two owners of one flag at startup', () => {
  expect(() =>
    buildHostAnswers(
      [
        { name: 'first', flags: { leases: true } },
        { name: 'second', flags: { leases: false } },
      ],
      createFakeClock(),
    ),
  ).toThrow('Duplicate flag: leases');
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
  expect(() =>
    buildHostAnswers([{ name, readHostInfo: () => Promise.resolve({}) }], createFakeClock()),
  ).toThrow('Unknown or reserved host section');
});
