import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { removeGroupRecord } from '../backends/firecracker/group-record';
import { buildSleepTag } from '../sleep/build-sleep-tag';
import { readTaggedArtifact } from '../storage/artifacts/read-tagged-artifact';
import { buildImpVmPaths } from '../storage/vm-paths';

async function setupTest(
  stack: AsyncDisposableStack,
  options: Parameters<typeof startTestImpd>[1] = {},
) {
  const frozenMs = Date.UTC(2026, 2, 4, 5, 6, 7);

  const ctx = await startTestImpd(stack, { frozenClockMs: frozenMs, ...options });

  await ctx.createTestImage('ubuntu');

  return { ...ctx, frozenMs };
}

test('it records the sleep time of an imp from the clock impd was given', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.setClock(ctx.frozenMs + 90_000);

  await ctx.client.imps.sleep({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  expect(imp.sleptAt?.getTime()).toBe(ctx.frozenMs + 90_000);
});

test('it stamps the memory a sleep commits with the clock impd was given', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.setClock(ctx.frozenMs + 90_000);

  await ctx.client.imps.sleep({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const meta = await readSleepMeta(ctx.db, imp.id);

  expect(meta?.createdAt).toBe(ctx.frozenMs + 90_000);
});

test('it commits forced sleep under its own kind and keeps the ordinary sleep layout', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const imp = await createReadyImp(ctx.client, { name: 'maple' });

  await ctx.client.imps.sleep({ name: 'maple' });
  await ctx.client.imps.wake({ name: 'maple' });
  await ctx.client.imps.sleep({ name: 'maple', force: true });

  const [ordinary] = await readOperationsOfKind(ctx.db, 'vm.sleep');
  const [forced] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');

  invariant(ordinary && forced);

  expect(ordinary.params).not.toHaveProperty('notice');
  expect(ordinary.finalStep).toBeNull();

  expect(ordinary.steps.map((step) => step.name)).toStrictEqual([
    'checkMemory',
    'copyMemoryBase',
    'pause',
    'writeMemory',
    'stop',
    'commitMemory',
    'removeGroup',
  ]);

  expect(forced.params).toHaveProperty('notice', {
    to: 'sleeping',
    how: 'forced',
    required: ['leases'],
  });

  expect([forced.state, forced.targetId, forced.finalStep]).toStrictEqual([
    'succeeded',
    imp.id,
    'stop',
  ]);
});

test.each([
  {
    moment: 'before-commit' as const,
    state: 'running',
    leases: ['hold', 'press'],
    events: [],
    step: 'running',
  },
  {
    moment: 'after-commit' as const,
    state: 'sleeping',
    leases: ['hold'],
    events: ['slept', 'released'],
    step: 'succeeded',
  },
])('it commits a forced sleep and its lease release once when interrupted $moment', async (row) => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({
    moment: row.moment,
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'sumac' });

  await ctx.client.leases.acquire({ name: 'sumac', label: 'press', ttlSeconds: 300 });
  await ctx.client.imps.hold({ name: 'sumac', seconds: 600 });

  const head = await ctx.db.log.readHead();

  const read = async () => {
    const [sleep] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');

    invariant(sleep);

    const record = await readImpByName(ctx.db, 'sumac');
    const leases = await ctx.client.leases.list({ name: 'sumac' });
    const events = await readLoggedEvents(ctx.db, head);
    const artifact = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

    return {
      id: sleep.id,
      operation: sleep.state,
      step: sleep.steps.find((step) => step.name === 'commitMemory')?.state,
      state: record?.state,
      hold: record?.holdUntil,
      leases: leases.map((lease) => lease.owner.label).toSorted(),
      memory: artifact?.id,
      events: events.flatMap((event) => (event.ev === 'ImpChanged' ? [event.reason] : [])),
    };
  };

  const sleeping = ctx.client.imps.sleep({ name: 'sumac', force: true });

  ignoreRejection(sleeping, 'interrupted by the simulated crash');

  await Promise.race([killer.stopped, sleeping]);

  const cut = await read();

  await ctx.restartImpd();
  await ctx.restartImpd();

  const recovered = await read();

  expect(cut).toStrictEqual({
    id: expect.any(String),
    operation: 'running',
    step: row.step,
    state: row.state,
    hold: new Date(ctx.frozenMs + 600_000),
    leases: [...row.leases],
    memory: `sl-${cut.id}`,
    events: [...row.events],
  });

  expect(recovered).toStrictEqual({
    ...cut,
    operation: 'succeeded',
    step: 'succeeded',
    state: 'sleeping',
    leases: ['hold'],
    events: ['slept', 'released'],
  });
});

test('it finishes staged memory when rollback removed the dead VM group before recovery', async () => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory', state: 'running' },
  });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'hazel' });

  await ctx.client.leases.acquire({ name: 'hazel', label: 'weave', ttlSeconds: 300 });

  const sleeping = ctx.client.imps.sleep({ name: 'hazel', force: true });

  ignoreRejection(sleeping, 'impd restarts during the memory commit');

  await Promise.race([killer.stopped, sleeping]);

  const paths = buildImpVmPaths(ctx.storage.resolveImpPaths(imp.id));

  removeGroupRecord(paths);

  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');
  const current = await readImpByName(ctx.db, 'hazel');
  const leases = await ctx.client.leases.list({ name: 'hazel' });
  const memory = await readSleepMeta(ctx.db, imp.id);

  expect([operation?.state, current?.state, leases, memory?.memoryMib]).toStrictEqual([
    'succeeded',
    'sleeping',
    [],
    imp.memoryMib,
  ]);
});

test('it retries after a stopped VM could not record its outcome and commits the snapshot', async () => {
  await using stack = new AsyncDisposableStack();

  const failure = buildTransactionFailure();

  const ctx = await setupTest(stack, { wrapDatabase: failure.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'pear' });

  await ctx.client.leases.acquire({ name: 'pear', label: 'roll', ttlSeconds: 300 });

  const stopped = ctx.fake.holdCall('stopVm', 'after');
  const sleeping = ctx.client.imps.sleep({ name: 'pear', force: true });

  await Promise.race([stopped.reached, sleeping]);

  failure.arm();
  stopped.release();

  const after = await sleeping;
  const leases = await ctx.client.leases.list({ name: 'pear' });
  const memory = await readSleepMeta(ctx.db, imp.id);

  expect([after.state, leases, memory?.memoryMib]).toStrictEqual(['sleeping', [], imp.memoryMib]);
});

test('it keeps admission when ownership is unknown and retries after the paused VM disappears', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const imp = await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.leases.acquire({ name: 'pine', label: 'mix', ttlSeconds: 300 });

  const running = await readImpByName(ctx.db, 'pine');

  invariant(running);

  const pid = getStubPid(ctx.fake, running);

  const before = await ctx.governor.readUsage();

  const written = ctx.fake.holdCall('writeMemory', 'after');
  const sleeping = ctx.client.imps.sleep({ name: 'pine', force: true });

  await Promise.race([written.reached, sleeping]);

  ctx.fake.setOwner(pid, { uid: null, cgroup: null });
  written.release();

  await expect(sleeping).rejects.toMatchObject({ code: 'PARKED' });

  const during = await ctx.governor.readUsage();
  const kept = await ctx.client.leases.list({ name: 'pine' });

  ctx.fake.alive.delete(pid);
  ctx.advance(60_000);

  await waitFor(async () => {
    const record = await readImpByName(ctx.db, 'pine');

    expect(record?.state).toBe('sleeping');
  });

  const released = await ctx.client.leases.list({ name: 'pine' });
  const memory = await readSleepMeta(ctx.db, imp.id);
  const after = await ctx.governor.readUsage();

  expect(during).toStrictEqual(before);
  expect(before.usedMib).toBeGreaterThan(0);
  expect(after).toMatchObject({ usedMib: 0, reservedMib: 0 });
  expect([kept.length, released.length, memory?.memoryMib]).toStrictEqual([1, 0, imp.memoryMib]);
});

test('it keeps committed memory if the caller loses the final read of a forced sleep', async () => {
  await using stack = new AsyncDisposableStack();

  const failure = buildTransactionFailure();

  const ctx = await setupTest(stack, { wrapDatabase: failure.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'oak' });

  const commit = ctx.fake.holdCall('commitMemory', 'before');
  const sleeping = ctx.client.imps.sleep({ name: 'oak', force: true });

  await Promise.race([commit.reached, sleeping]);

  failure.armRead('operations');
  commit.release();

  await expect(sleeping).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const current = await readImpByName(ctx.db, 'oak');
  const memory = await readSleepMeta(ctx.db, imp.id);

  expect([current?.state, memory?.memoryMib]).toStrictEqual(['sleeping', imp.memoryMib]);
});
