import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { readImpByName, updateImpActivity } from '../../../platform/db/list-imps';
import { waitForOutcome } from '../../../test-utils/imps/wait-for-outcome';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildRefused } from '../../tables/refused';
import type { ImpID } from '../../tables/types';

async function setupTest(
  options: Pick<TestImpdOptions, 'boundaries' | 'env' | 'frozenClockMs'> = {},
) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const harness = await startTestImpd(stack, options);

  await harness.createTestImage('ubuntu');

  const holdAwake = (id: string) => {
    const core = harness.impd.tableCore;

    return core.transact((trx) =>
      core.imps.writeImp(
        trx,
        { id: toTagged<ImpID>(id), by: 'impd' },
        { awakeUntilMs: harness.now() + 60_000 },
      ),
    );
  };

  return Object.assign(harness, { holdAwake });
}

test('it sleeps an imp that was not used since the last use that the caller saw', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const refusal = await ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  const after = await readImpByName(ctx.db, 'dev');

  expect(refusal).toBeNull();
  expect(after?.state).toBe('sleeping');
});

test('it refuses with BUSY an imp that was used after the last use that the caller saw', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const lastUseMs = imp.lastActiveAt.getTime();

  await updateImpActivity(ctx.db, imp.id, new Date(lastUseMs + 1000));

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'idle', lastUseMs });

  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
});

test('it sleeps an imp however recently it was used for a caller that saw no last use', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  await updateImpActivity(ctx.db, imp.id, new Date(imp.lastActiveAt.getTime() + 1000));

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  expect(refusal).toBeNull();
});

test.each([{ lastUseMs: Number.MAX_SAFE_INTEGER }, { lastUseMs: null }])(
  'it refuses with BUSY an imp that is held awake, with a last use of $lastUseMs',
  async (row) => {
    const ctx = await setupTest();
    const imp = await ctx.imps.createImp({ name: 'dev' });

    await ctx.holdAwake(imp.id);

    const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'test', lastUseMs: row.lastUseMs });

    expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
  },
);

test.each([{ lastUseMs: Number.MAX_SAFE_INTEGER }, { lastUseMs: null }])(
  'it refuses with BUSY an image builder, with a last use of $lastUseMs',
  async (row) => {
    const ctx = await setupTest();
    const builder = await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

    const refusal = await ctx.imps.trySleep({
      id: builder.id,
      why: 'test',
      lastUseMs: row.lastUseMs,
    });

    expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
  },
);

test('it refuses with BUSY an imp with an open connection', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  onTestFinished(ctx.imps.tracker.open(imp.id, 'proxy'));

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
});

test('it refuses with BUSY at once when another caller has the turn of the imp', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const holding = ctx.imps.withImp({ kind: 'name', name: 'dev' }, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(imp.id)).toBeTrue();
  });

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  gate.resolve();

  await holding;

  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
});

test('it refuses with SLEEP_FAILED when the snapshot fails, and logs why', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.queue('sleep', 'fail');

  const lines = captureImpdLogs();

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  expect(refusal).toStrictEqual(
    buildRefused('SLEEP_FAILED', 'The last try to put it to sleep failed. See impd’s log.'),
  );

  expect(lines).toStrictEqual(['WARNING impd.imps imp=dev could not sleep: snapshot failed']);
});

test('it refuses with DISK_FULL when the disk has no room for the memory, and keeps the error', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.diskUsage.availableBytes = 0;

  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  expect(refusal).toStrictEqual(
    buildRefused('DISK_FULL', 'The disk has no room to save its memory. Free disk space.'),
  );

  expect(ctx.imps.readDiskFullError()).toBeInstanceOf(Error);
});

test('it answers with the refusal of a part that objects', async () => {
  const objection = buildRefused('WORK_RUNNING', 'A job runs in it.');

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'jobs',
          hookCodes: { stop: ['WORK_RUNNING'] },
          hooks: { beforeStop: () => Promise.resolve(objection) },
        },
      ],
    },
  });

  const imp = await ctx.imps.createImp({ name: 'dev' });
  const refusal = await ctx.imps.trySleep({ id: imp.id, why: 'budget', lastUseMs: null });

  expect(refusal).toStrictEqual(objection);
});

test('it gives way to a request that opens while the sleep waits for a young guest', async () => {
  const ctx = await setupTest({ env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000' } });
  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.setGuestUptime(0);

  const sleeping = ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  await waitFor(() => {
    expect(ctx.imps.isWaitingForYoungGuest(imp.id)).toBeTrue();
  });

  const request = ctx.imps.openGuest(
    { kind: 'name', name: 'dev' },
    { countAs: 'proxy', mode: 'wake', isRequest: true },
  );

  const settled = await waitForOutcome(sleeping, 2000);
  const refusal = await sleeping;
  const running = await request;

  onTestFinished(running.end);

  expect({
    settled,
    refusal,
    state: running.imp.state,
    wokeMs: running.wokeMs,
  }).toStrictEqual({
    settled: 'done',
    refusal: buildRefused('BUSY', 'It was in use when it was due to sleep.'),
    state: 'running',
    wokeMs: null,
  });

  expect(ctx.logs).toContain('INFO impd.imps imp=dev sleep (idle) gave way: the imp turned busy');
});

test('it gives way to a hold that starts while the sleep waits for a young guest', async () => {
  const ctx = await setupTest({ env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000' } });
  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.setGuestUptime(0);

  const sleeping = ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  await waitFor(() => {
    expect(ctx.imps.isWaitingForYoungGuest(imp.id)).toBeTrue();
  });

  await ctx.holdAwake(imp.id);

  const settled = await waitForOutcome(sleeping, 2000);
  const refusal = await sleeping;
  const after = await readImpByName(ctx.db, 'dev');

  expect({ settled, refusal, state: after?.state }).toStrictEqual({
    settled: 'done',
    refusal: buildRefused('BUSY', 'It was in use when it was due to sleep.'),
    state: 'running',
  });
});

test('it sleeps no guest before its 1.5 s when a boot needs its memory', async () => {
  const ctx = await setupTest({
    env: {
      IMP_RAM_BUDGET_MIB: '1000',
      IMP_DEFAULT_MEMORY_MIB: '256',
      IMP_BOOT_RESERVE_PERCENT: '100',
    },
    frozenClockMs: Date.parse('2026-10-09T12:00:00Z'),
  });

  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'b' });
  await ctx.imps.createImp({ name: 'c' });

  ctx.fake.setGuestUptime(100);

  await ctx.imps.createImp({ name: 'big', memoryMib: 720 });

  const imps = await ctx.imps.listImps();

  const waits = ctx.logs.flatMap(
    (line) => /waited (?<ms>\d+)ms for a young guest/u.exec(line)?.groups?.['ms'] ?? [],
  );

  expect({ imps: imps.map((imp) => [imp.name, imp.state]), waits }).toStrictEqual({
    imps: [
      ['a', 'sleeping'],
      ['b', 'sleeping'],
      ['big', 'running'],
      ['c', 'sleeping'],
    ],
    waits: ['1400', '1400', '1400'],
  });
});
