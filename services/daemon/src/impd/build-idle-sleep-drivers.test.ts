import { expect, mock, test } from 'bun:test';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { SleepOutcome, TrySleep } from '../core/turns/create-try-sleep';
import { buildIdleSleepDrivers } from './build-idle-sleep-drivers';
import type { IdleSleepRuntime } from './types';

function setupTest() {
  const trySleepImp = mock<TrySleep>(() => Promise.resolve('slept'));
  const readParked = mock<IdleSleepRuntime['readParked']>();

  return { trySleepImp, readParked, drivers: buildIdleSleepDrivers({ trySleepImp, readParked }) };
}

test.each<{
  readonly title: string;
  readonly outcome: SleepOutcome;
  readonly answer: Refused | null;
}>([
  { title: 'no refusal once it slept', outcome: 'slept', answer: null },
  {
    title: 'BUSY for an imp in use',
    outcome: 'skipped',
    answer: buildRefused('BUSY', 'It was in use when it was due to sleep.'),
  },
  {
    title: 'DISK_FULL for a full disk',
    outcome: 'diskFull',
    answer: buildRefused('DISK_FULL', 'The disk has no room to save its memory. Free disk space.'),
  },
  {
    title: 'SLEEP_FAILED for a sleep that broke',
    outcome: 'failed',
    answer: buildRefused('SLEEP_FAILED', 'The last try to put it to sleep failed. See impd’s log.'),
  },
  {
    title: 'the refusal of the part that objects',
    outcome: buildRefused('WORK_RUNNING', 'A job runs in it.'),
    answer: buildRefused('WORK_RUNNING', 'A job runs in it.'),
  },
])('it answers a try to sleep with $title', async (row) => {
  const ctx = setupTest();

  ctx.trySleepImp.mockResolvedValue(row.outcome);

  const refusal = await ctx.drivers.trySleep({ id: 'fig', lastUseMs: 1000, why: 'idle 60s' });

  expect(refusal).toStrictEqual(row.answer);
});

test('it tries the sleep as idle, and only for an imp unused since the last use it saw', async () => {
  const ctx = setupTest();

  await ctx.drivers.trySleep({ id: 'fig', lastUseMs: 1000, why: 'idle 60s' });

  expect(ctx.trySleepImp.mock.calls).toStrictEqual([
    ['fig', 'idle 60s', { by: 'idle', seenActiveAt: 1000 }],
  ]);
});

test('it answers PARKED with the operation that is parked on the imp', () => {
  const ctx = setupTest();

  ctx.readParked.mockReturnValue({ id: 'op-7', why: 'its disk is gone' });

  expect(ctx.drivers.readParked('fig')).toStrictEqual({
    kind: 'refused',
    code: 'PARKED',
    message: 'Operation op-7 is parked: its disk is gone. Only remove works on this imp.',
  });
});

test('it finds no refusal for an imp with nothing parked', () => {
  const ctx = setupTest();

  expect(ctx.drivers.readParked('fig')).toBeNull();
});
