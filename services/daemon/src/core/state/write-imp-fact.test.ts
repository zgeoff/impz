import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import { readImpDiskStatus } from '../../platform/db/read-imp-disk-status';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildSeeder } from '../../test-utils/build-seeder';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { commitImpFact, writeImpFact } from './write-imp-fact';

async function setupTest() {
  const clock = createFakeClock();

  const deps = await createTestDatabase(clock.now);

  return { ...deps, clock, seed: buildSeeder(deps) };
}

test('it refuses a late sleep of a VM that another VM replaced', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_799_999_999_000);

  const current = await ctx.seed.runningImp();
  const head = await ctx.db.log.readHead();

  const changed = await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: current.id,
      at: 1_800_000_000_000,
      fact: {
        kind: 'sleeping',
        vmID: 'v_first',
        fault: { bootID: 'boot-y', owners: new Set(['v_first']), seenAt: 1_800_000_000_000 },
        sleptAt: new Date(1_800_000_000_000),
        detail: { trigger: 'idle' },
      },
    }),
  );

  const after = await readImpById(ctx.db, current.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect(changed).toBeNull();
  expect(after).toStrictEqual(current);
  expect(events).toBeEmpty();
});

test('it logs a wake with the new VM and counts that wake once', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_799_999_999_000);

  const sleeping = await ctx.seed.sleepingImp();
  const head = await ctx.db.log.readHead();

  const changed = await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: sleeping.id,
      at: 1_800_000_000_000,
      fact: {
        kind: 'running',
        vmID: 'v_second',
        firecrackerVersion: 'v1.18.1',
        detail: { durationMs: 21 },
      },
    }),
  );

  const stored = await readImpById(ctx.db, sleeping.id);
  const events = await readLoggedEvents(ctx.db, head);

  const expected = {
    ...sleeping,
    state: 'running' as const,
    vmId: 'v_second',
    diskChangedAtMs: null,
    error: null,
    hasOopsHold: false,
    sleptAt: null,
    awakeSince: new Date(1_800_000_000_000),
    firecrackerVersion: 'v1.18.1',
    wakeCount: sleeping.wakeCount + 1,
  };

  expect(changed).toStrictEqual(expected);
  expect(stored).toStrictEqual(expected);

  expect(events).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: expected,
      reason: 'woke',
      detail: { durationMs: 21 },
      seq: head + 1,
      at: new Date(1_800_000_000_000),
    },
  ]);
});

test('#commitImpFact sets the state and the fields the change names', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const running = await commitImpFact(ctx.db, imp, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  expect(running).toMatchObject({
    state: 'running',
    vmId: 'v_first',
    firecrackerVersion: 'v1.17.0',
  });
});

test('#commitImpFact keeps the fields the change leaves out', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const sleeping = await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: 'v_first',
    detail: {},
    sleptAt: new Date('2026-10-02T00:00:00Z'),
  });

  const failed = await commitImpFact(ctx.db, sleeping, { kind: 'failed', error: 'boot timed out' });

  expect(failed).toMatchObject({
    state: 'error',
    error: 'boot timed out',
    sleptAt: new Date('2026-10-02T00:00:00Z'),
    firecrackerVersion: 'v1.17.0',
  });
});

test('#commitImpFact keeps the oops hold through a change that writes no error', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const held = await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  const restored = await commitImpFact(ctx.db, held, {
    kind: 'disk-swapped',
    checkpointId: 'checkpoint',
    diskBytes: 4096,
    durationMs: 0,
    needsNewIdentity: true,
  });

  expect(restored).toMatchObject({ hasOopsHold: true, error: 'a kernel oops killed firecracker' });
});

test('#commitImpFact retains the oops hold through a later error', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp();

  const held = await seedImpFact(ctx.db, imp.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(0),
    oom: false,
    fault: { owners: null, seenAt: Number.POSITIVE_INFINITY, bootID: null },
  });

  const failed = await commitImpFact(ctx.db, held, { kind: 'failed', error: 'boot timed out' });

  expect(failed).toMatchObject({ hasOopsHold: true, error: 'boot timed out' });
});

test('#commitImpFact logs the change with its reason', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const head = await ctx.db.log.readHead();

  const running = await commitImpFact(ctx.db, imp, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  invariant(running);

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'ImpChanged',
      imp: running,
      reason: 'booted',
      detail: {},
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('#writeImpFact counts a wake', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: null,
    detail: {},
    sleptAt: new Date(0),
  });

  const woken = await withImpTransaction(ctx.db, (trx, at) =>
    writeImpFact(trx, {
      id: imp.id,
      at,
      fact: { kind: 'running', vmID: 'v_second', detail: {}, firecrackerVersion: 'v1.18.1' },
    }),
  );

  expect(woken?.wakeCount).toBe(1);
});

test('#commitImpFact adds the awake span to the awake time when the imp stops', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const running = await commitImpFact(ctx.db, imp, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  invariant(running?.awakeSince);

  ctx.clock.advance(5000);

  const stopped = await commitImpFact(ctx.db, running, { kind: 'stopped' });

  expect(stopped?.awakeMs).toBe(5000);
});

test('#commitImpFact keeps the awake span of a running imp marked running again as adopted', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp();

  ctx.clock.advance(800);

  const adopted = await commitImpFact(ctx.db, imp, { kind: 'adopted', vmID: imp.vmId });

  expect(adopted?.awakeSince).toStrictEqual(imp.awakeSince);
});

test('#commitImpFact returns null for an imp that is not there', async () => {
  const ctx = await setupTest();

  await expect(
    commitImpFact(
      ctx.db,
      { id: 'imp-missing', state: 'creating', vmId: null },
      { kind: 'stopped' },
    ),
  ).resolves.toBeNull();
});

test('#commitImpFact adds no awake time when a repair ends the span before its start', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const running = await commitImpFact(ctx.db, imp, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  invariant(running?.awakeSince);

  const repaired = await commitImpFact(
    ctx.db,
    { id: imp.id, state: 'running', vmId: 'v_first' },
    {
      kind: 'lost',
      sleptAt: null,
      awakeUntil: new Date(running.awakeSince.getTime() - 5000),
      fault: null,
      oom: false,
    },
  );

  expect(repaired?.awakeMs).toBe(running.awakeMs);
});

test('#commitImpFact ignores a stale sleeping row with the same null VM ID', async () => {
  const ctx = await setupTest();
  const sleeping = await ctx.seed.sleepingImp();
  const stopped = await seedImpFact(ctx.db, sleeping.id, { kind: 'stopped' });
  const head = await ctx.db.log.readHead();
  const stale = await commitImpFact(ctx.db, sleeping, { kind: 'failed', error: 'delayed fault' });
  const after = await readImpById(ctx.db, sleeping.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect({ stale, after, events }).toStrictEqual({ stale: null, after: stopped, events: [] });
});

test('#commitImpFact leaves an expected row that a new VM took over under the same state', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_second',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const stale = await commitImpFact(
    ctx.db,
    { id: imp.id, state: 'running', vmId: 'v_first' },
    { kind: 'stopped' },
  );

  expect(stale).toBeNull();
});

test('#commitImpFact clears the vmId when it stops the imp', async () => {
  const ctx = await setupTest();
  const running = await ctx.seed.runningImp();
  const stopped = await commitImpFact(ctx.db, running, { kind: 'stopped' });

  expect(stopped?.vmId).toBeNull();
});

test('#commitImpFact applies the change while the row matches what it expects', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const fresh = await commitImpFact(
    ctx.db,
    { id: imp.id, state: 'running', vmId: 'v_first' },
    { kind: 'stopped' },
  );

  expect(fresh).toMatchObject({ state: 'stopped', vmId: null });
});

test('#commitImpFact matches an expected row with no VM', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const stopped = await commitImpFact(
    ctx.db,
    { id: imp.id, state: 'creating', vmId: null },
    { kind: 'stopped' },
  );

  expect(stopped?.state).toBe('stopped');
});

test('#commitImpFact keeps the firecracker version a compare-and-set write carries', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  const running = await commitImpFact(
    ctx.db,
    { id: imp.id, state: 'stopped', vmId: null },
    {
      kind: 'booted',
      vmID: 'v_first',
      bootID: null,
      cause: 'start',
      firecrackerVersion: 'v1.18.2',
      identityReset: false,
      detail: {},
    },
  );

  expect(running?.firecrackerVersion).toBe('v1.18.2');
});

test('#commitImpFact refuses a move the lifecycle table does not list', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const stopped = await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  await expect(
    commitImpFact(ctx.db, stopped, {
      kind: 'lost',
      sleptAt: new Date(1),
      awakeUntil: new Date(1),
      fault: null,
      oom: false,
    }),
  ).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

test('#commitImpFact refuses a compare-and-set move the lifecycle table does not list', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  await expect(
    commitImpFact(
      ctx.db,
      { id: imp.id, state: 'stopped', vmId: null },
      { kind: 'lost', sleptAt: new Date(1), awakeUntil: new Date(1), fault: null, oom: false },
    ),
  ).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

test('#writeImpFact writes inside the transaction of the caller, and returns null for an imp that is not as expected', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  const written = await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: imp.id,
      at: 1_800_000_000_000,
      fact: { kind: 'sleeping', vmID: 'v_old', sleptAt: new Date(1_800_000_000_000), detail: {} },
    }),
  );

  const read = await readImpById(ctx.db, imp.id);

  expect({ written, state: read?.state }).toStrictEqual({ written: null, state: 'running' });
});

test('#writeImpFact appends the event of the change in the same transaction', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'booted',
    vmID: 'v_first',
    bootID: null,
    cause: 'start',
    firecrackerVersion: 'v1.17.0',
    identityReset: false,
    detail: {},
  });

  await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: 'v_first',
    detail: {},
    sleptAt: new Date(0),
  });

  await ctx.db.transaction().execute((trx) =>
    writeImpFact(trx, {
      id: imp.id,
      at: 1_800_000_000_000,
      fact: { kind: 'running', vmID: 'v_second', firecrackerVersion: 'v1.17.0', detail: {} },
    }),
  );

  const events = await readLoggedEvents(ctx.db, 0);

  expect(events.at(-1)).toMatchObject({ ev: 'ImpChanged', reason: 'woke' });
});

test('#writeImpFact stamps a wake with the time of the database clock', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const imp = await ctx.seed.imp();

  await seedImpFact(ctx.db, imp.id, {
    kind: 'sleeping',
    vmID: null,
    detail: {},
    sleptAt: new Date(0),
  });

  const woken = await withImpTransaction(ctx.db, (trx, at) =>
    writeImpFact(trx, {
      id: imp.id,
      at,
      fact: { kind: 'running', vmID: 'v_second', detail: {}, firecrackerVersion: 'v1.18.1' },
    }),
  );

  expect(woken?.awakeSince).toStrictEqual(new Date(1_700_000_000_000));
});

test('#commitImpFact records only one hold and event for a lost VM', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(800);

  const running = await ctx.seed.runningImp();
  const head = await ctx.db.log.readHead();

  ctx.clock.advance(200);

  const changed = await commitImpFact(ctx.db, running, {
    kind: 'lost',
    awakeUntil: new Date(930),
    sleptAt: null,
    oom: false,
    fault: { bootID: 'boot-lime', owners: null, seenAt: 900 },
  });

  const events = await readLoggedEvents(ctx.db, head);

  const expected = {
    ...running,
    state: 'stopped' as const,
    vmId: null,
    error: 'a kernel oops killed firecracker',
    hasOopsHold: true,
    oopsBootId: 'boot-lime',
    diskChangedAtMs: 1000,
    awakeMs: 130,
    awakeSince: null,
  };

  const persisted = await readImpById(ctx.db, running.id);

  expect(persisted).toStrictEqual(expected);
  expect(changed).toStrictEqual(expected);

  expect(events).toStrictEqual([
    {
      ev: 'ImpChanged',
      at: new Date(1000),
      seq: head + 1,
      imp: expected,
      reason: 'repaired',
      detail: { trigger: 'a kernel oops killed firecracker' },
    },
  ]);
});

test('#commitImpFact starts the clock when a surviving VM finally stops and stamps a same-size restore', async () => {
  const ctx = await setupTest();
  const running = await ctx.seed.runningImp();

  ctx.clock.advance(100);

  const survivor = await seedImpFact(ctx.db, running.id, {
    kind: 'failed',
    error: 'still alive',
    survivor: running.vmId,
  });

  ctx.clock.advance(50);

  const stopped = await seedImpFact(ctx.db, running.id, { kind: 'stopped' });

  ctx.clock.advance(50);

  const restored = await seedImpFact(ctx.db, running.id, {
    kind: 'disk-swapped',
    checkpointId: 'garden',
    diskBytes: running.diskBytes,
    durationMs: 2,
    needsNewIdentity: false,
  });

  ctx.clock.advance(50);

  const failed = await seedImpFact(ctx.db, running.id, { kind: 'failed', error: 'missing grant' });

  expect([
    running.diskChangedAtMs,
    survivor.diskChangedAtMs,
    stopped.diskChangedAtMs,
    restored.diskChangedAtMs,
    failed.diskChangedAtMs,
  ]).toStrictEqual([null, null, 150, 200, 200]);
});

test('#commitImpFact advances the disk time on growth, offline fit and measured size changes', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const stopped = await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

  const diskBytes = stopped.diskBytes + 4096;

  ctx.clock.advance(20);

  const grown = await seedImpFact(ctx.db, imp.id, { kind: 'disk-grown', diskBytes });

  ctx.clock.advance(20);

  const fitted = await seedImpFact(ctx.db, imp.id, { kind: 'disk-fitted', vmID: null });

  ctx.clock.advance(20);

  const unchanged = await seedImpFact(ctx.db, imp.id, { kind: 'disk-measured', diskBytes });

  ctx.clock.advance(20);

  const changed = await seedImpFact(ctx.db, imp.id, {
    kind: 'disk-measured',
    diskBytes: diskBytes - 512,
  });

  expect([
    stopped.diskChangedAtMs,
    grown.diskChangedAtMs,
    fitted.diskChangedAtMs,
    unchanged.diskChangedAtMs,
    changed.diskChangedAtMs,
  ]).toStrictEqual([0, 20, 40, 40, 80]);
});

test.each([
  { diskBytes: 1024, resized: false },
  { diskBytes: 2048, resized: true },
  { diskBytes: 512, resized: true },
])('#commitImpFact records a completed disk of $diskBytes bytes', async (row) => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp({ diskBytes: 1024 });
  const diskBefore = await readImpDiskStatus(ctx.db, imp.id);
  const head = await ctx.db.log.readHead();

  invariant(diskBefore);

  const fact = {
    kind: 'disk-written',
    disk: { bytes: row.diskBytes, pending: true, expected: diskBefore },
  } as const;

  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const blocker = withImpTransaction(ctx.db, () => {
    held.resolve();

    return release.promise;
  });

  await held.promise;

  const committing = commitImpFact(ctx.db, imp, fact);

  ctx.clock.advance(100);
  release.resolve();

  await blocker;

  const saved = await committing;
  const persisted = await readImpById(ctx.db, imp.id);
  const events = await readLoggedEvents(ctx.db, head);

  const expected = {
    ...imp,
    diskBytes: row.diskBytes,
    isDiskGrowPending: true,
    diskChangedAtMs: 100,
  };

  const expectedEvents: typeof events = row.resized
    ? [{ ev: 'ImpChanged', imp: expected, reason: 'resized', seq: head + 1, at: new Date(100) }]
    : [];

  expect([saved, persisted]).toStrictEqual([expected, expected]);
  expect(events).toStrictEqual(expectedEvents);
});

test('#commitImpFact drops a completed disk fact queued behind a state change', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp({ diskBytes: 1024 });
  const diskBefore = await readImpDiskStatus(ctx.db, imp.id);

  invariant(diskBefore);

  const fact = {
    kind: 'disk-written',
    disk: { bytes: 2048, pending: true, expected: diskBefore },
  } as const;

  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const stopping = withImpTransaction(ctx.db, async (trx, at) => {
    held.resolve();

    await release.promise;

    return writeImpFact(trx, { id: imp.id, at, fact: { kind: 'stopped', expected: imp } });
  });

  await held.promise;

  const committing = commitImpFact(ctx.db, imp, fact);

  ctx.clock.advance(100);
  release.resolve();

  const [stopped, saved] = await Promise.all([stopping, committing]);
  const persisted = await readImpById(ctx.db, imp.id);

  invariant(stopped);

  expect(stopped.state).toBe('stopped');
  expect(saved).toBeNull();
  expect(persisted).toStrictEqual(stopped);
});

test.each([
  { bytes: 4096, pending: true, elapsedMs: 100 },
  { bytes: 1024, pending: true, elapsedMs: 0 },
  { bytes: 1024, pending: false, elapsedMs: 100 },
])(
  '#commitImpFact drops an older completion after recording $bytes bytes, pending $pending at $elapsedMs ms',
  async (disk) => {
    const ctx = await setupTest();
    const sleeping = await ctx.seed.sleepingImp({ diskBytes: 1024 });
    const observed = await readImpDiskStatus(ctx.db, sleeping.id);
    const head = await ctx.db.log.readHead();

    invariant(observed);

    ctx.clock.advance(disk.elapsedMs);

    const newer = await commitImpFact(ctx.db, observed, {
      kind: 'disk-written',
      disk: { bytes: disk.bytes, pending: disk.pending, expected: observed },
    });

    invariant(newer);

    const newerEvents = await readLoggedEvents(ctx.db, head);

    const stale = await commitImpFact(ctx.db, observed, {
      kind: 'disk-written',
      disk: { bytes: 2048, pending: false, expected: observed },
    });

    const saved = await readImpById(ctx.db, observed.id);
    const events = await readLoggedEvents(ctx.db, head);

    expect([stale, saved, events]).toStrictEqual([null, newer, newerEvents]);
  },
);

test('#commitImpFact drops an older disk completion after a same-size write with a surviving VM', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(10);

  const running = await ctx.seed.runningImp({ diskBytes: 1024 });

  await seedImpFact(ctx.db, running.id, {
    kind: 'failed',
    error: 'the VM did not stop',
    survivor: running.vmId,
  });

  const observed = await readImpDiskStatus(ctx.db, running.id);
  const head = await ctx.db.log.readHead();

  invariant(observed);

  ctx.clock.advance(10);

  const newer = await commitImpFact(ctx.db, observed, {
    kind: 'disk-written',
    disk: { bytes: 1024, pending: false, expected: observed },
  });

  invariant(newer);

  const stale = await commitImpFact(ctx.db, observed, {
    kind: 'disk-written',
    disk: { bytes: 2048, pending: true, expected: observed },
  });

  const saved = await readImpById(ctx.db, observed.id);
  const savedDisk = await readImpDiskStatus(ctx.db, observed.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect([
    newer.vmId,
    newer.diskChangedAtMs,
    observed.storedDiskChangedAtMs,
    savedDisk?.storedDiskChangedAtMs,
    stale,
    saved,
    events,
  ]).toStrictEqual([running.vmId, null, 10, 20, null, newer, []]);
});

test('#commitImpFact stamps a VM end even when the interrupted launch never attached to its row', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.sleepingImp();

  ctx.clock.advance(10);

  const fallback = await seedImpFact(ctx.db, imp.id, {
    kind: 'fallback',
    vmID: 'v_resume',
    fault: null,
  });

  ctx.clock.advance(10);

  const failed = await seedImpFact(ctx.db, imp.id, {
    kind: 'failed',
    endedVM: 'v_boot',
    survivor: null,
    error: 'boot failed',
  });

  expect([fallback.diskChangedAtMs, failed.diskChangedAtMs]).toStrictEqual([10, 20]);
});
