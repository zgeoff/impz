import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { getStubPid } from '../../../test-utils/core/get-stub-pid';
import { buildCatalogStop } from '../../../test-utils/platform/build-catalog-stop';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../../test-utils/platform/build-transaction-failure';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { waitForInterruption } from '../../../test-utils/platform/wait-for-interruption';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { readGroupRecord, removeGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { buildImpVmPaths } from '../../../vm/storage/vm-paths';
import { readTaggedArtifact } from '../../files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { readImpByName } from '../../rows/list-imps';

async function setupTest(
  stack: AsyncDisposableStack,
  options: Parameters<typeof startTestImpd>[1] = {},
) {
  const frozenMs = Date.UTC(2026, 2, 4, 5, 6, 7);
  const catalog = buildCatalogStop(() => ctx.impd.tableCore);

  const ctx = await startTestImpd(stack, {
    frozenClockMs: frozenMs,
    ...options,
    boundaries: {
      ...options.boundaries,
      stopParts: [catalog, ...(options.boundaries?.stopParts ?? [])],
    },
  });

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
    required: expect.arrayContaining(['stop-catalog']),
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
    catalog: undefined,
    events: [],
    step: 'running',
  },
  {
    moment: 'after-commit' as const,
    state: 'sleeping',
    catalog: 'recorded',
    events: ['slept', 'updated'],
    step: 'succeeded',
  },
])('it commits a forced sleep and its catalog write once when interrupted $moment', async (row) => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({
    moment: row.moment,
    stopAt: 1,
    step: { kind: 'vm.forced-sleep', name: 'commitMemory' },
  });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'sumac' });
  const head = await ctx.db.log.readHead();

  const read = async () => {
    const [sleep] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');

    invariant(sleep);

    const record = await readImpByName(ctx.db, 'sumac');
    const events = await readLoggedEvents(ctx.db, head);
    const artifact = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

    return {
      id: sleep.id,
      operation: sleep.state,
      step: sleep.steps.find((step) => step.name === 'commitMemory')?.state,
      state: record?.state,
      catalog: record?.labels['catalog'],
      memory: artifact?.id,
      events: events.flatMap((event) => (event.ev === 'ImpChanged' ? [event.reason] : [])),
    };
  };

  const sleeping = ctx.client.imps.sleep({ name: 'sumac', force: true });

  await waitForInterruption(killer.stopped, sleeping);

  const cut = await read();

  await ctx.restartImpd();
  await ctx.restartImpd();

  const recovered = await read();

  expect(cut).toStrictEqual({
    id: expect.any(String),
    operation: 'running',
    step: row.step,
    state: row.state,
    catalog: row.catalog,
    memory: `sl-${cut.id}`,
    events: [...row.events],
  });

  expect(recovered).toStrictEqual({
    ...cut,
    operation: 'succeeded',
    step: 'succeeded',
    state: 'sleeping',
    catalog: 'recorded',
    events: ['slept', 'updated'],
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

  const sleeping = ctx.client.imps.sleep({ name: 'hazel', force: true });

  await waitForInterruption(killer.stopped, sleeping);

  const paths = buildImpVmPaths(ctx.storage.resolveImpPaths(imp.id));

  const [interrupted] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');

  expect(interrupted?.steps.find((step) => step.name === 'commitMemory')?.state).toBe('running');
  expect(ctx.fake.alive.size).toBe(0);
  expect(readGroupRecord(paths)?.vmm?.pid).toBeNumber();

  removeGroupRecord(paths);

  expect(readGroupRecord(paths)).toBeNull();

  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, 'vm.forced-sleep');
  const current = await readImpByName(ctx.db, 'hazel');
  const memory = await readSleepMeta(ctx.db, imp.id);

  expect([
    operation?.state,
    current?.state,
    current?.labels['catalog'],
    memory?.memoryMib,
  ]).toStrictEqual(['succeeded', 'sleeping', 'recorded', imp.memoryMib]);
});

test('it retries after a stopped VM could not record its outcome and commits the snapshot', async () => {
  await using stack = new AsyncDisposableStack();

  const failure = buildTransactionFailure();

  const ctx = await setupTest(stack, { wrapDatabase: failure.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'pear' });

  const stopped = ctx.fake.holdCall('stopVm', 'after');
  const sleeping = ctx.client.imps.sleep({ name: 'pear', force: true });

  await Promise.race([stopped.reached, sleeping]);

  failure.arm();
  stopped.release();

  const after = await sleeping;
  const memory = await readSleepMeta(ctx.db, imp.id);

  expect([after.state, after.labels?.['catalog'], memory?.memoryMib]).toStrictEqual([
    'sleeping',
    'recorded',
    imp.memoryMib,
  ]);
});

test('it keeps admission when ownership is unknown and retries after the paused VM disappears', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const imp = await createReadyImp(ctx.client, { name: 'pine' });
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
  const kept = await readImpByName(ctx.db, 'pine');

  ctx.fake.alive.delete(pid);
  ctx.advance(60_000);

  await waitFor(async () => {
    const record = await readImpByName(ctx.db, 'pine');

    expect(record?.state).toBe('sleeping');
  });

  const recorded = await readImpByName(ctx.db, 'pine');
  const memory = await readSleepMeta(ctx.db, imp.id);
  const after = await ctx.governor.readUsage();

  expect(during).toStrictEqual(before);
  expect(before.usedMib).toBeGreaterThan(0);
  expect(after).toMatchObject({ usedMib: 0, reservedMib: 0 });

  expect([kept?.labels['catalog'], recorded?.labels['catalog'], memory?.memoryMib]).toStrictEqual([
    undefined,
    'recorded',
    imp.memoryMib,
  ]);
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
