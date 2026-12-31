import { expect, test } from 'bun:test';
import { createHostWarnings } from './create-host-warnings';

function setupTest() {
  const host: { parked: readonly string[]; isLow: boolean } = { parked: [], isLow: false };

  const warnings = createHostWarnings({
    facts: {
      readDiskStatus: () =>
        Promise.resolve({
          usedBytes: 90,
          availableBytes: 10,
          pendingBytes: 0,
          reserveBytes: 5,
          isLow: host.isLow,
        }),
    },
    listParked: () => host.parked.map((id) => ({ id })),
    parts: [
      { name: 'orchard', listWarnings: () => [{ code: 'DRY', message: 'DRY: water the trees' }] },
      { name: 'cellar' },
    ],
  });

  return { host, warnings };
}

test('it gives a caller the warnings of the other parts', () => {
  const ctx = setupTest();

  expect(ctx.warnings.listCallerWarnings(true)).toStrictEqual([
    { code: 'DRY', message: 'DRY: water the trees' },
  ]);
});

test('it names the parked operations to a caller who may manage the host', () => {
  const ctx = setupTest();

  ctx.host.parked = ['op-1', 'op-2'];

  expect(ctx.warnings.listCallerWarnings(true)).toStrictEqual([
    {
      code: 'WORK_PARKED',
      message:
        'WORK_PARKED: 2 operations are parked; `impz operations list` says why, and removing the imp ends its work',
      operations: ['op-1', 'op-2'],
    },
    { code: 'DRY', message: 'DRY: water the trees' },
  ]);
});

test('it only counts the parked operations for any other caller', () => {
  const ctx = setupTest();

  ctx.host.parked = ['op-1'];

  expect(ctx.warnings.listCallerWarnings(false)).toStrictEqual([
    {
      code: 'WORK_PARKED',
      message:
        'WORK_PARKED: 1 operation is parked; `impz operations list` says why, and removing the imp ends its work',
    },
    { code: 'DRY', message: 'DRY: water the trees' },
  ]);
});

test('it gives /health its own warnings, with no operation in them', () => {
  const ctx = setupTest();

  ctx.host.parked = ['op-1'];

  expect(ctx.warnings.listWarnings()).toStrictEqual([
    {
      code: 'WORK_PARKED',
      message:
        'WORK_PARKED: 1 operation is parked; `impz operations list` says why, and removing the imp ends its work',
    },
  ]);
});

test('it warns of a disk that a check found low', async () => {
  const ctx = setupTest();

  ctx.host.isLow = true;

  await ctx.warnings.runCheck();

  expect(ctx.warnings.listWarnings()).toStrictEqual([
    {
      code: 'DISK_LOW',
      message:
        'DISK_LOW: little disk space is left; run `impz system gc`, or remove checkpoints and images',
    },
  ]);
});

test('it drops the warning once a check finds room again', async () => {
  const ctx = setupTest();

  ctx.host.isLow = true;

  await ctx.warnings.runCheck();

  ctx.host.isLow = false;

  await ctx.warnings.runCheck();

  expect(ctx.warnings.listWarnings()).toStrictEqual([]);
});
