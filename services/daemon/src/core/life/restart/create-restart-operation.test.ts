import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { readOpenOperations, readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import type { StubVmRunner } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listColdBoots } from '../../../platform/db/list-cold-boots';
import { readImpById } from '../../../platform/db/list-imps';
import { joinImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { buildKillPoints } from '../../../test-utils/platform/build-kill-points';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../../test-utils/platform/build-transaction-failure';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedAwakeUntil } from '../../../test-utils/platform/seed-awake-until';
import { seedImpFact } from '../../../test-utils/platform/seed-imp-fact';
import { seedPrunedOperation } from '../../../test-utils/platform/seed-no-operations';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { BootParamsSchema, RESTORE_BOOT_KIND } from '../../../vm/runtime/boot-params';
import { TEMPLATE_RESTORE_KIND, WakeParamsSchema } from '../../../vm/runtime/wake-params';
import { buildWatchdogSlot } from '../../../vm/storage/build-imp-paths';
import { RESTART_KIND } from './create-restart-operation';

interface GuestMemory {
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
}

type Options = NonNullable<Parameters<typeof startTestImpd>[1]>;

async function setupTest(
  options: Options = {},
  action: 'snapshot' | 'restart' = 'snapshot',
  memory?: GuestMemory,
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    ...options,
    frozenClockMs: Date.UTC(2026, 5, 1),
    env: { IMP_WATCHDOG_ACTION: action, IMP_WATCHDOG_TIMEOUT_S: '10', ...options.env },
  });

  await harness.createTestImage('ubuntu');

  const name = 'birch';

  const imp = await createReadyImp(harness.client, { name, ...memory });

  await seedAwakeUntil(harness.impd.tableCore, imp.id, harness.now() + 900_000);

  const db = harness.db;

  const head = await db.log.readHead();
  const original = await readImpById(db, imp.id);

  invariant(original && original.vmId !== null);

  const slot = buildWatchdogSlot(harness.storage.resolveImpPaths(imp.id).directory);

  const trigger = async () => {
    const watchdog = harness.impd.watchdog;

    invariant(watchdog);

    watchdog.follow(original, { kind: 'silent' });
    harness.advance(11_000);
    harness.fake.queue('agentReady', 'fail', 'fail');
    watchdog.follow(original, { kind: 'silent' });

    await watchdog.settle();
  };

  const read = async () => {
    const [work] = await readOperationsOfKind(db, RESTART_KIND);
    const boots = await readOperationsOfKind(db, RESTORE_BOOT_KIND);
    const captures = await readOperationsOfKind(db, 'vm.sleep');
    const events = await readLoggedEvents(db, head);
    const row = await readImpById(db, imp.id);
    const causes = await listColdBoots(db, imp.id);

    return {
      work,
      row,
      boots,
      captures,
      causes: causes.map((boot) => boot.cause),
      changes: events.flatMap((event) => (event.ev === 'ImpChanged' ? [event.reason] : [])),
    };
  };

  const waitForEnd = async () => {
    await waitFor(async () => {
      const open = await readOpenOperations(db);

      expect(open.map((entry) => entry.kind)).toStrictEqual([]);
    });
  };

  const checkResult = async () => {
    await waitForEnd();

    const done = await read();

    expect(done.work).toMatchObject({
      state: 'succeeded',
      finalStep: 'stop',
      params: { vmId: original.vmId, action: 'snapshot' },
    });

    expect(done.row?.holdUntil).toStrictEqual(original.holdUntil);

    const stops = done.boots[0]?.error?.code === 'admission_lost' ? 2 : 1;

    expect(done.changes.filter((change) => change === 'stopped')).toHaveLength(stops);
    expect(done.captures).toHaveLength(1);

    const [capture] = done.captures;

    expect(capture).toMatchObject({
      parentId: done.work?.id,
      params: { vmId: original.vmId, commit: null },
    });

    expect(done.work?.steps[0]?.undoRecord).toStrictEqual({
      childId: capture?.id,
      record: { vmId: original.vmId },
    });

    expect(existsSync(slot.snapshotDir)).toBe(capture?.state === 'succeeded');

    if (capture?.state === 'succeeded') {
      expect(statSync(slot.snapshotDir).mode & 0o777).toBe(0o700);

      for (const path of [slot.vmstate, slot.memFile, slot.snapshotMeta]) {
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
    }

    expect(done.boots).toHaveLength(1);

    const [child] = done.boots;

    invariant(child && done.work);

    const vm = BootParamsSchema.parse(child.params);

    expect(child.parentId).toBe(done.work?.id);

    expect(done.work?.steps[1]?.undoRecord).toStrictEqual({
      childId: child.id,
      record: { vmId: vm.vmId },
    });

    expect(harness.fake.alive.has(getStubPid(harness.fake, original))).toBe(false);

    if (child.state === 'succeeded') {
      expect(done.row).toMatchObject({ state: 'running', vmId: vm.vmId });
      expect(done.causes).toStrictEqual(['watchdog', 'start']);
      expect([...harness.fake.alive]).toStrictEqual([getStubPid(harness.fake, vm)]);
    } else {
      expect(child.state).toBe('failed');

      expect(done.row).toMatchObject({
        state: child.error?.code === 'admission_lost' ? 'stopped' : 'error',
        vmId: null,
      });

      expect(done.row?.error).toBeTruthy();
      expect(done.causes).toStrictEqual(['start']);
      expect(harness.fake.alive.size).toBe(0);
    }
  };

  return Object.assign(harness, { checkResult, trigger, original, slot, read, waitForEnd, name });
}

test('it asks the restart hook before a failed stop and keeps a surviving VM and its awake deadline', async () => {
  const notices: string[] = [];

  const ctx = await setupTest(
    {
      boundaries: {
        stopParts: [
          {
            name: 'meter',
            hooks: {
              beforeStop: (target, notice) => {
                notices.push([target.name, notice.how, notice.to].join(' '));

                return Promise.resolve(new Error('ignored on restart'));
              },
            },
          },
        ],
      },
    },
    'restart',
  );

  ctx.fake.queue('stop', 'fail');

  await ctx.trigger();

  const done = await ctx.read();

  expect(done.work?.error?.message).toContain(String(ctx.original.vmId));
  expect(notices).toStrictEqual(['birch restart stopped']);
  expect(done.work).toMatchObject({ state: 'failed', error: { code: 'VM_ALIVE' } });

  expect(done.row).toMatchObject({
    state: 'error',
    vmId: ctx.original.vmId,
    holdUntil: ctx.original.holdUntil,
  });

  expect(ctx.fake.alive.has(getStubPid(ctx.fake, ctx.original))).toBe(true);
  expect(done.boots).toHaveLength(0);
  expect(done.causes).toStrictEqual(['start']);
});

test('it tells each part once of the guest that a restart booted', async () => {
  const vmIDs: string[] = [];

  const ctx = await setupTest(
    {
      boundaries: {
        startParts: [
          {
            name: 'traffic',
            hooks: {
              afterStart: (guest) => {
                vmIDs.push(guest.vmId);

                return Promise.resolve();
              },
            },
          },
        ],
      },
    },
    'restart',
  );

  await ctx.trigger();

  const done = await ctx.read();

  expect(vmIDs).toStrictEqual([String(ctx.original.vmId), String(done.row?.vmId)]);
});

test('it asks the restart hook before capture and commits its rows with the checked stop', async () => {
  const events: string[] = [];

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'meter',
          hooks: {
            beforeStop: async (target, notice) => {
              const current = await ctx.read();

              events.push(
                [
                  notice.how,
                  current.work?.currentStep,
                  current.captures.length,
                  ctx.fake.alive.size,
                ].join(' '),
              );

              return async (joined) => {
                invariant(joined);

                await joinImpTransaction(ctx.db, joined, async (trx) => {
                  const stopped = await readImpById(trx, target.id);
                  const [work] = await readOperationsOfKind(trx, RESTART_KIND);

                  events.push(
                    [work?.steps[0]?.state, stopped?.state, ctx.fake.alive.size].join(' '),
                  );
                });
              };
            },
          },
        },
      ],
    },
  });

  await ctx.trigger();

  expect(events).toStrictEqual(['restart stop 0 1', 'succeeded stopped 0']);
});

test('it checks the guest again after committing its boot and before ending the restart', async () => {
  const killer = buildOperationKiller({
    moment: 'after-commit',
    step: { kind: RESTART_KIND, name: 'boot' },
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await Promise.race([ctx.trigger(), killer.stopped]);

  const cut = await ctx.read();

  expect(cut.row?.state).toBe('running');
  expect(cut.work?.state).toBe('running');

  ctx.fake.alive.clear();

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const done = await ctx.read();

  expect(done.row).toMatchObject({ state: 'error', vmId: null });
  expect(done.row?.error).toContain('exited before the restart finished');
  expect(done.boots).toHaveLength(1);
});

test.each(['queued', 'running'] as const)(
  'it recovers a %s restart before taking the watchdog snapshot',
  async (state) => {
    const first = buildOperationKiller({
      moment: 'after-commit',
      step: { kind: RESTART_KIND, name: 'stop', state },
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: first.wrap });

    await Promise.race([first.stopped, ctx.trigger()]);

    const cut = await ctx.read();

    expect(cut.work?.steps[0]?.state).toBe(state);
    expect(cut.captures).toBeEmpty();

    await ctx.restartImpd();
    await ctx.checkResult();
  },
);

test.each(['ok', 'fail'] as const)(
  'it links a watchdog template boot with outcome %s and any kernel fallback',
  async (outcome) => {
    const vmm = buildStubVmm();
    const start = vmm.startGeneration;

    vmm.startGeneration = () => {
      const runner = start();
      const original = runner.waitForGuest;

      const wait: StubVmRunner['waitForGuest'] = async (group, paths, request) => {
        const result = await original(group, paths, request);

        return request.kind === 'claimed'
          ? { ...result, bootId: '4c98f712-cdcf-4c83-85b2-bb27650d8c17' }
          : result;
      };

      return Object.assign(runner, { waitForGuest: wait });
    };

    const ctx = await setupTest(
      { vmm, env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' } },
      'restart',
    );

    await ctx.imps.createImp({ name: 'linden', image: 'ubuntu' });
    await ctx.imps.bootTemplates?.stop();

    ctx.fake.queue('restore', outcome);

    await ctx.trigger();

    const done = await ctx.read();
    const templates = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

    expect(
      templates
        .filter((template) => template.parentId === done.work?.id)
        .map((template) => template.state),
    ).toStrictEqual([outcome === 'ok' ? 'succeeded' : 'failed']);

    const count = outcome === 'ok' ? 0 : 1;

    expect(done.boots).toHaveLength(count);
    expect(done.causes).toStrictEqual(['watchdog', 'start']);
    expect(done.row?.state).toBe('running');
  },
);

test('it logs an admission refusal and leaves the imp stopped with its awake deadline', async () => {
  const first = buildOperationKiller({
    moment: 'after-commit',
    step: { kind: RESTART_KIND, name: 'stop' },
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: first.wrap });

  await Promise.race([ctx.trigger(), first.stopped]);

  await ctx.restartImpd(undefined, {
    env: { IMP_RAM_BUDGET_MIB: '128', IMP_BOOT_RESERVE_PERCENT: '100' },
  });

  await ctx.waitForEnd();

  const done = await ctx.read();

  expect(done.row).toMatchObject({
    state: 'stopped',
    vmId: null,
    holdUntil: ctx.original.holdUntil,
  });

  expect(done.row?.error).toBeTruthy();
  expect(done.work?.state).toBe('succeeded');
  expect(done.boots).toBeEmpty();
});

test.each(['ok', 'fail'] as const)(
  'it goes on after a snapshot failure and guest resume %s',
  async (resume) => {
    const ctx = await setupTest();

    ctx.fake.queue('sleep', 'fail');
    ctx.fake.queue('guestResume', resume);

    await ctx.trigger();
    await ctx.checkResult();

    expect(existsSync(ctx.slot.snapshotDir)).toBe(false);
  },
);

test.each(
  [true, false].flatMap((recovery) =>
    Array.from({ length: 71 }, (_, index) => ({
      cut: index === 70 ? Infinity : index + 1,
      recovery,
    })),
  ),
)(
  'it recovers watchdog work interrupted at boundary $cut during recovery $recovery',
  async (row) => {
    const cut = row.cut;
    const recovery = row.recovery;

    const first = buildOperationKiller({
      moment: 'after-commit',
      step: { kind: RESTART_KIND, name: 'stop', state: 'running' },
      stopAt: 1,
    });

    const points = buildKillPoints(cut);

    onTestFinished(points.unwind);

    const vmm = buildStubVmm();
    const start = vmm.startGeneration;
    const launches: string[] = [];
    let armed = false;
    let initial = recovery;
    const ready = Promise.withResolvers<void>();

    vmm.startGeneration = () => {
      const runner = start();

      const visit: typeof points.wrapCall = points.hasStopped()
        ? (_name, run) => run(new AbortController().signal)
        : points.wrapCall;

      const wrapped: StubVmRunner = {
        ...runner,
        createMemoryFiles: (...args) =>
          visit('createMemoryFiles', () => runner.createMemoryFiles(...args)),
        pause: (...args) => visit('pause', () => runner.pause(...args)),
        writeMemory: (...args) => visit('writeMemory', () => runner.writeMemory(...args)),
        finishMemory: (...args) => visit('finishMemory', () => runner.finishMemory(...args)),
        commitMemory: (...args) => visit('commitMemory', () => runner.commitMemory(...args)),
        stopVm: (...args) => visit('stopVm', () => runner.stopVm(...args)),
        launch: (plan) =>
          visit('launch', () => {
            if (armed) {
              launches.push(plan.vmId);
            }

            return runner.launch(plan);
          }),
        configureBoot: (...args) => visit('configureBoot', () => runner.configureBoot(...args)),
        resume: (...args) => visit('resume', () => runner.resume(...args)),
        waitForGuest: (...args) => visit('waitForGuest', () => runner.waitForGuest(...args)),
      };

      return wrapped;
    };

    const ctx = await setupTest({
      vmm,
      wrapDatabase: (db) => (initial ? first.wrap(db) : points.wrapDatabase(db)),
      boundaries: {
        stopParts: [
          {
            name: 'measure',
            hooks: {
              beforeStop: async () => {
                if (recovery) {
                  await ready.promise;
                }

                armed = true;

                points.arm();

                return null;
              },
            },
          },
        ],
      },
    });

    if (recovery) {
      await Promise.race([ctx.trigger(), first.stopped]);

      initial = false;

      await ctx.restartImpd();

      ready.resolve();

      await Promise.race([points.stopped, ctx.waitForEnd()]);
    } else {
      await Promise.race([points.stopped, ctx.trigger()]);
    }

    if (points.hasStopped()) {
      await points.stopped;

      await ctx.restartImpd();
    }

    await ctx.checkResult();

    expect(launches.length).toBeLessThanOrEqual(1);
    expect(ctx.fake.snapshotTypes.length).toBeLessThanOrEqual(1);

    const boundaries = [
      'commit',
      'commit',
      'commit',
      'commit',
      'createMemoryFiles',
      'commit',
      'commit',
      'pause',
      'commit',
      'commit',
      'writeMemory',
      'commit',
      'commit',
      'stopVm',
      'commit',
      'commitMemory',
      'commit',
      'commit',
      'commit',
      'commit',
      'write',
      'commit',
      'commit',
      'commit',
      'launch',
      'commit',
      'configureBoot',
      'commit',
      'resume',
      'commit',
      'waitForGuest',
      'commit',
      'commit',
      'commit',
      'commit',
    ].flatMap((name) => [
      ['before', name],
      ['after', name],
    ]);

    expect(points.hasStopped()).toBe(Number.isFinite(cut));

    expect(
      points.trace.map((point) => [
        point.moment,
        point.kind === 'driver' ? point.method : point.kind,
      ]),
    ).toStrictEqual(boundaries.slice(0, cut));
  },
);

test.each(['pause', 'launch'] as const)(
  'it keeps the parent parked behind a failed child write during %s',
  async (step) => {
    const failure = buildTransactionFailure();

    const ctx = await setupTest({ wrapDatabase: failure.wrap });

    const use = ctx.impd.imps.tracker.reserve(ctx.original.id, 'exec', () => {});

    use.bind(ctx.original.vmId);

    onTestFinished(use.end);

    const gate = ctx.fake.holdCall(step, 'after');

    onTestFinished(gate.release);

    const run = ctx.trigger();

    await gate.reached;

    failure.arm();
    gate.release();

    await run;

    const stopped = await ctx.read();

    const runner = ctx.impd.governed.operations;
    const child = step === 'pause' ? stopped.captures[0] : stopped.boots[0];
    const parent = stopped.work;

    invariant(child && parent);

    expect(runner.readParked(child.id)).not.toBeNull();
    expect(runner.listParked().find((entry) => entry.id === parent.id)?.canRetry).toBe(false);

    await expect(ctx.client.operations.get({ id: child.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    await expect(ctx.imps.stopImp({ kind: 'name', name: ctx.name })).rejects.toMatchObject({
      code: 'PARKED',
      data: { operationId: parent.id },
    });

    if (step === 'launch') {
      await ctx.imps.destroyImp({ kind: 'name', name: ctx.name });

      expect(ctx.fake.alive.size).toBe(0);
      expect(runner.listParked()).toBeEmpty();

      return;
    }

    expect(ctx.impd.imps.tracker.count(ctx.original.id)).toBe(1);
    expect(stopped.boots).toBeEmpty();
    expect(ctx.fake.alive.size).toBe(1);

    ctx.advance(60_000);

    await waitFor(() => {
      expect(runner.listParked().find((entry) => entry.id === parent.id)?.canRetry).toBe(true);
    });

    ctx.advance(60_000);

    await ctx.checkResult();

    expect(ctx.impd.imps.tracker.count(ctx.original.id)).toBe(0);
  },
);

test.each([true, false])(
  'it never launches a second VM if a completed boot is pruned and the guest survives %s',
  async (survives) => {
    const killer = buildOperationKiller({
      moment: 'before-commit',
      step: { kind: RESTART_KIND, name: 'boot' },
      stopAt: 1,
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await Promise.race([ctx.trigger(), killer.stopped]);

    const cut = await ctx.read();

    const [child] = cut.boots;

    invariant(child?.state === 'succeeded');

    const vm = BootParamsSchema.parse(child.params);

    if (!survives) {
      ctx.fake.alive.clear();
    }

    await seedPrunedOperation(ctx.db, child.id);

    await ctx.restartImpd();
    await ctx.waitForEnd();

    const done = await ctx.read();

    expect(done.row).toMatchObject({ state: 'error', vmId: survives ? vm.vmId : null });
    expect(done.boots).toHaveLength(0);
    expect(done.causes).toStrictEqual(['start']);
    expect(ctx.fake.alive.has(getStubPid(ctx.fake, vm))).toBe(survives);
  },
);

test('it records a startup kernel fault when a watchdog restart owns a missing VM', async () => {
  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { kind: RESTART_KIND, name: 'stop', state: 'running' },
  });

  const owners = new Set<string>();

  const boot = '5a5a7c58-40ac-4d83-aeed-97c69bb64c36';

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    boundaries: {
      imps: {
        kernelOops: {
          readFlag: () => (owners.size === 0 ? 'clear' : 'set'),
          isOopsed: () => owners.size > 0,
          readOopsSeenAt: (baseline) =>
            baseline === true && owners.size > 0 ? Date.UTC(2026, 5, 1, 1) : null,
          readCurrentBootId: () => boot,
          readOopsOwners: () => owners,
        },
      },
    },
  });

  await Promise.race([ctx.trigger(), killer.stopped]);

  const current = await ctx.read();

  invariant(typeof current.row?.vmId === 'string');

  owners.add(current.row.vmId);
  ctx.fake.alive.clear();

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const done = await ctx.read();

  expect(done.row).toMatchObject({
    state: 'stopped',
    vmId: null,
    hasOopsHold: true,
    oopsBootId: boot,
  });

  expect(done.boots).toBeEmpty();
});

test.each([
  { kind: RESTORE_BOOT_KIND, name: 'launch', state: 'succeeded', expected: 'error' },
  { kind: RESTART_KIND, name: 'boot', state: 'succeeded', expected: 'error' },
  { kind: 'vm.sleep', name: 'writeMemory', state: 'running', expected: 'stopped' },
] as const)('it holds a kernel fault while recovering $kind at $name', async (row) => {
  const killer = buildOperationKiller({ moment: 'after-commit', step: row, stopAt: 1 });

  const owners = new Set<string>();

  const writes: string[] = [];
  const boot = '4139d5fe-7cfd-4d5c-bfd7-f181776def53';

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    boundaries: {
      imps: {
        kernelOops: {
          readFlag: () => (owners.size === 0 ? 'clear' : 'set'),
          isOopsed: () => owners.size > 0,
          readOopsSeenAt: (baseline) =>
            baseline === true && owners.size > 0 ? Date.UTC(2026, 5, 1, 1) : null,
          readCurrentBootId: () => boot,
          readOopsOwners: () => owners,
        },
      },
      stopParts: [
        {
          name: 'meter',
          hooks: {
            beforeStop: () =>
              Promise.resolve(async (joined) => {
                invariant(joined);

                await joinImpTransaction(ctx.db, joined, async (trx) => {
                  const [pending] = await readOperationsOfKind(trx, RESTART_KIND);
                  const current = await readImpById(trx, ctx.original.id);

                  writes.push(
                    [pending?.steps[0]?.state, current?.state, current?.hasOopsHold].join(' '),
                  );
                });
              }),
          },
        },
      ],
    },
  });

  await Promise.race([ctx.trigger(), killer.stopped]);

  const cut = await ctx.read();

  const vmId =
    row.kind === RESTORE_BOOT_KIND
      ? BootParamsSchema.parse(cut.boots[0]?.params).vmId
      : cut.row?.vmId;

  invariant(vmId !== null && vmId !== undefined);

  owners.add(vmId);
  ctx.fake.alive.clear();

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const done = await ctx.read();

  expect(done.work?.state).toBe('succeeded');

  expect(done.row).toMatchObject({
    state: row.expected,
    vmId: null,
    hasOopsHold: true,
    oopsBootId: boot,
  });

  expect(ctx.impd.governed.operations.listParked()).toBeEmpty();

  if (row.kind === 'vm.sleep') {
    expect(done.boots).toBeEmpty();
    expect(writes).toStrictEqual(['succeeded stopped true']);
  }

  await expect(ctx.client.imps.start({ name: ctx.name })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('it completes the checked stop after an older diagnostic undo already wrote stopped', async () => {
  const killer = buildOperationKiller({
    moment: 'before-commit',
    step: { kind: RESTART_KIND, name: 'stop' },
    stopAt: 1,
  });

  const writes: string[] = [];

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    boundaries: {
      stopParts: [
        {
          name: 'meter',
          hooks: {
            beforeStop: () =>
              Promise.resolve(async (joined) => {
                invariant(joined);

                await joinImpTransaction(ctx.db, joined, async (trx) => {
                  const [work] = await readOperationsOfKind(trx, RESTART_KIND);

                  writes.push(work?.steps[0]?.state ?? 'missing');
                });
              }),
          },
        },
      ],
    },
  });

  await Promise.race([ctx.trigger(), killer.stopped]);

  const cut = await ctx.read();

  expect(cut.row?.state).toBe('running');
  expect(cut.captures[0]?.state).toBe('succeeded');

  writes.length = 0;

  await seedImpFact(ctx.db, ctx.original.id, { kind: 'stopped' });

  await ctx.restartImpd();
  await ctx.checkResult();

  expect(writes).toStrictEqual(['succeeded']);
});

test('it never retries a template on the kernel after a fault held its disk', async () => {
  const owners = new Set<string>();

  const boot = '07cc06c5-9581-497e-b7cc-1f21ac95864b';

  const ctx = await setupTest(
    {
      env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
      boundaries: {
        imps: {
          kernelOops: {
            readFlag: () => (owners.size === 0 ? 'clear' : 'set'),
            isOopsed: () => owners.size > 0,
            readOopsSeenAt: () => (owners.size > 0 ? Date.UTC(2026, 5, 1, 1) : null),
            readCurrentBootId: () => boot,
            readOopsOwners: () => owners,
          },
        },
      },
    },
    'restart',
  );

  await ctx.imps.createImp({ name: 'pine', image: 'ubuntu' });
  await ctx.imps.bootTemplates?.stop();

  const hold = ctx.fake.holdCall('claimParkedGuest', 'before');

  onTestFinished(hold.release);

  ctx.fake.queue('claim', 'fail');

  const run = ctx.trigger();

  await hold.reached;

  const templates = await readOperationsOfKind(ctx.db, TEMPLATE_RESTORE_KIND);

  const child = templates.find((work) => work.state === 'running');

  invariant(child);

  const params = WakeParamsSchema.parse(child.params);

  owners.add(params.vmId);
  hold.release();

  await run;

  const done = await ctx.read();

  expect(done.work?.state).toBe('succeeded');
  expect(done.boots).toBeEmpty();
  expect(done.row).toMatchObject({ state: 'error', hasOopsHold: true, oopsBootId: boot });
});

test('it rejects a replacement with a live stray on the same socket', async () => {
  const killer = buildOperationKiller({
    moment: 'after-commit',
    step: { kind: RESTART_KIND, name: 'boot' },
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: killer.wrap });

  await Promise.race([ctx.trigger(), killer.stopped]);

  const cut = await ctx.read();

  const paths = buildTestVmPaths(ctx.dataDir, ctx.original.id);
  const stray = ctx.fake.spawnOrphan({ paths, pidFile: false });

  ctx.fake.queue('stop', 'fail');

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const done = await ctx.read();

  expect(ctx.fake.alive.has(stray)).toBeTrue();
  expect(done.row).toMatchObject({ state: 'error', vmId: cut.row?.vmId });
  expect(done.row?.error).toContain('share this imp');
  expect(done.work?.result).toContain('share this imp');
});

test('it frees the previous watchdog diagnostic before reserving space for a replacement', async () => {
  const previous: { file?: string } = {};

  const ctx = await setupTest({
    boundaries: {
      readDiskSpace: () => {
        const available = previous.file !== undefined && existsSync(previous.file) ? 6 : 8;

        return Promise.resolve({ usedBytes: 0, availableBytes: available * 1024 ** 3 });
      },
    },
  });

  previous.file = ctx.slot.memFile;

  mkdirSync(ctx.slot.snapshotDir, { recursive: true });
  writeFileSync(previous.file, 'old image');

  await ctx.trigger();
  await ctx.checkResult();

  const text = await Bun.file(previous.file).text();

  expect(text).toBe('mem');
});

test.each([true, false])(
  'it charges an elastic replacement when its child was pruned %s',
  async (pruned) => {
    const pool = { freeMib: 0, totalMib: 512 };

    const killer = buildOperationKiller({
      moment: 'after-commit',
      step: {
        kind: RESTORE_BOOT_KIND,
        name: 'waitForGuest',
        state: pruned ? 'succeeded' : 'running',
      },
      stopAt: 1,
    });

    const ctx = await setupTest(
      {
        wrapDatabase: killer.wrap,
        env: { IMP_HUGE_PAGES: '2M', IMP_ELASTIC_POOL_PAGES: 'on' },
        readHugePagePool: () => ({ ...pool }),
        readHugetlbMib: () => Promise.resolve(0),
        poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
      },
      'restart',
      { memoryMib: 256, maxMemoryMib: 512 },
    );

    const before = ctx.fake.bootPlans[0]?.hugePages;

    expect(before).not.toBe('2M');

    pool.freeMib = 512;

    await Promise.race([ctx.trigger(), killer.stopped]);

    const cut = await ctx.read();

    const [child] = cut.boots;

    invariant(child);

    expect(BootParamsSchema.parse(child.params).hugePages).toBe('2M');
    expect(cut.row?.state).toBe('stopped');

    if (pruned) {
      await seedPrunedOperation(ctx.db, child.id);
    } else {
      ctx.fake.queue('stop', 'fail', 'fail', 'fail');
    }

    await ctx.restartImpd();

    if (pruned) {
      await ctx.waitForEnd();

      const done = await ctx.read();

      expect(done.row?.state).toBe('error');
    } else {
      expect(ctx.impd.governed.operations.readParked(child.id)).not.toBeNull();
      expect(ctx.fake.alive.size).toBe(1);
    }

    await expect(
      createReadyImp(ctx.client, { name: 'competing', memoryMib: 256, maxMemoryMib: 256 }),
    ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

    if (pruned) {
      // Even after both operations expire, the replacement is still alive on pool pages.
      const done = await ctx.read();

      invariant(done.work?.state === 'succeeded');

      await seedPrunedOperation(ctx.db, done.work.id);

      await ctx.restartImpd();

      const recorded = await ctx.read();

      const replacement = BootParamsSchema.parse(child.params);

      expect(recorded.row).toMatchObject({ state: 'error', vmId: replacement.vmId });
      expect(ctx.fake.alive.has(getStubPid(ctx.fake, replacement))).toBe(true);

      await expect(
        createReadyImp(ctx.client, { name: 'another', memoryMib: 256, maxMemoryMib: 256 }),
      ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

      await ctx.client.imps.stop({ name: ctx.name, force: true });

      const next = await createReadyImp(ctx.client, {
        name: 'final',
        memoryMib: 256,
        maxMemoryMib: 256,
      });

      expect(next.state).toBe('running');
    }
  },
);

test('it leaves a proven off-pool survivor off the pool after restarting impd', async () => {
  const pool = { totalMib: 512, freeMib: 0 };

  const ctx = await setupTest(
    {
      env: { IMP_HUGE_PAGES: '2M', IMP_ELASTIC_POOL_PAGES: 'on' },
      readHugePagePool: () => ({ ...pool }),
      readHugetlbMib: () => Promise.resolve(0),
      poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
    },
    'restart',
    { memoryMib: 256, maxMemoryMib: 512 },
  );

  ctx.fake.queue('stop', 'fail');

  await ctx.trigger();

  pool.freeMib = 512;

  await ctx.restartImpd();

  const done = await ctx.read();

  expect(done.row).toMatchObject({ state: 'error', vmId: ctx.original.vmId });
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, ctx.original))).toBe(true);

  const next = await createReadyImp(ctx.client, {
    name: 'neighbor',
    memoryMib: 256,
    maxMemoryMib: 256,
  });

  expect(next.state).toBe('running');
});
