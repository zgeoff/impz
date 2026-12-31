import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildRefused } from '../../tables/refused';
import { createStartHooks } from './create-start-hooks';
import type { StartPart } from './types';

function setupTest(parts: readonly StartPart[]) {
  const timers: (() => void)[] = [];

  return {
    timers,
    logs: captureImpdLogs(),
    hooks: createStartHooks({
      parts,
      startTimer: (fire) => {
        timers.push(fire);

        return () => {};
      },
    }),
  };
}

test('#requireStart asks one part after another, in the order of the list', async () => {
  const calls: string[] = [];
  const first = Promise.withResolvers<null>();

  const ctx = setupTest([
    {
      name: 'policy',
      hooks: {
        beforeStart: (imp) => {
          calls.push(`policy ${imp.id} ${imp.name}`);

          return first.promise;
        },
      },
    },
    { name: 'clock' },
    {
      name: 'broker',
      hooks: {
        beforeStart: (imp) => {
          calls.push(`broker ${imp.id} ${imp.name}`);

          return Promise.resolve(null);
        },
      },
    },
  ]);

  const asked = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' });
  const callsBefore = [...calls];

  first.resolve(null);

  await asked;

  expect([callsBefore, calls]).toStrictEqual([
    ['policy imp-1 ash'],
    ['policy imp-1 ash', 'broker imp-1 ash'],
  ]);
});

test('#requireStart throws the refusal of a part, and asks no later part', async () => {
  const later = mock(() => Promise.resolve(null));

  const ctx = setupTest([
    {
      name: 'policy',
      hookCodes: { start: ['PRECONDITION_FAILED'] },
      hooks: {
        beforeStart: () =>
          Promise.resolve(buildRefused('PRECONDITION_FAILED', 'No route.', { via: 'eth0' })),
      },
    },
    { name: 'broker', hooks: { beforeStart: later } },
  ]);

  const refused = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' });

  await expect(refused).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'No route.',
    data: { via: 'eth0' },
  });

  expect(later).not.toHaveBeenCalled();
});

test('#requireStart refuses the start and logs the part when the part refuses with a code it never declared', async () => {
  const ctx = setupTest([
    {
      name: 'policy',
      hookCodes: { start: ['PRECONDITION_FAILED'] },
      hooks: { beforeStart: () => Promise.resolve(buildRefused('LEASED', 'In use.')) },
    },
  ]);

  const refused = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' });

  await expect(refused).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'ash did not start, because the policy part of impd gave no answer. Start it again.',
  });

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy gave no answer to the start: undeclared start refusal LEASED',
  ]);
});

test('#requireStart refuses the start when a part throws', async () => {
  const ctx = setupTest([
    { name: 'policy', hooks: { beforeStart: () => Promise.reject(new Error('down')) } },
  ]);

  const refused = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' });

  await expect(refused).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy gave no answer to the start: down',
  ]);
});

test('#requireStart refuses the start when a part hangs over its limit', async () => {
  const ctx = setupTest([{ name: 'policy', hooks: { beforeStart: () => new Promise(() => {}) } }]);
  const refused = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' });

  ctx.timers[0]?.();

  await expect(refused).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy gave no answer to the start: the hook gave no answer in 10 s',
  ]);
});

test('#requireStart stops waiting for a part when the start is cancelled', async () => {
  const caller = new AbortController();

  const ctx = setupTest([{ name: 'policy', hooks: { beforeStart: () => new Promise(() => {}) } }]);
  const refused = ctx.hooks.requireStart({ id: 'imp-1', name: 'ash' }, caller.signal);

  caller.abort();

  await expect(refused).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy gave no answer to the start: the wait for the hook was cancelled',
  ]);
});

test('#runAfterStart logs a part that throws, and still tells the next part of the guest', async () => {
  const guests: { id: string; name: string; vmId: string }[] = [];

  const ctx = setupTest([
    { name: 'policy', hooks: { afterStart: () => Promise.reject(new Error('down')) } },
    {
      name: 'broker',
      hooks: {
        afterStart: (guest) => {
          guests.push(guest);

          return Promise.resolve();
        },
      },
    },
  ]);

  await ctx.hooks.runAfterStart({ id: 'imp-1', name: 'ash', vmId: 'vm-1' });

  expect(guests).toStrictEqual([{ id: 'imp-1', name: 'ash', vmId: 'vm-1' }]);

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy did not finish its part of the start: down',
  ]);
});

test('#runAfterStart gives up on a part that hangs over its limit', async () => {
  const ctx = setupTest([{ name: 'policy', hooks: { afterStart: () => new Promise(() => {}) } }]);
  const told = ctx.hooks.runAfterStart({ id: 'imp-1', name: 'ash', vmId: 'vm-1' });

  ctx.timers[0]?.();

  await told;

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.imps imp=ash policy did not finish its part of the start: the hook gave no answer in 10 s',
  ]);
});

test('#runAfterSlotFreed returns no name when each part let the slot go', async () => {
  const ctx = setupTest([
    { name: 'policy', hooks: { afterSlotFreed: () => Promise.resolve() } },
    { name: 'broker' },
  ]);

  const silent = await ctx.hooks.runAfterSlotFreed(buildMockSlotLease());

  expect(silent).toStrictEqual([]);
});

test('#runAfterSlotFreed returns the names of the parts that threw or hung, and still asks the others', async () => {
  const freed = mock(() => Promise.resolve());

  const ctx = setupTest([
    { name: 'policy', hooks: { afterSlotFreed: () => Promise.reject(new Error('down')) } },
    { name: 'broker', hooks: { afterSlotFreed: () => new Promise(() => {}) } },
    { name: 'proxy', hooks: { afterSlotFreed: freed } },
  ]);

  const asked = ctx.hooks.runAfterSlotFreed(buildMockSlotLease());

  await waitFor(() => {
    expect(ctx.timers).toHaveLength(2);
  });

  ctx.timers[1]?.();

  const silent = await asked;

  expect([silent, freed.mock.calls.length]).toStrictEqual([['policy', 'broker'], 1]);
});

test('#runAfterSlotFreed joins the work that a part has not ended, in place of asking it again', async () => {
  const slow = Promise.withResolvers<void>();
  const free = mock(() => slow.promise);
  const lease = buildMockSlotLease();
  const ctx = setupTest([{ name: 'policy', hooks: { afterSlotFreed: free } }]);
  const first = ctx.hooks.runAfterSlotFreed(lease);

  ctx.timers[0]?.();

  const silent = await first;

  const second = ctx.hooks.runAfterSlotFreed(lease);

  slow.resolve();

  const later = await second;

  expect([silent, later, free.mock.calls.length]).toStrictEqual([['policy'], [], 1]);
});
