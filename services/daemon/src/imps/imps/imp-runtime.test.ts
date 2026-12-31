import { expect, jest, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ActivitySchema,
  FRAME_TYPES,
  OKSchema,
  PingSchema,
  RequestSchema,
  StartedSchema,
  decodeJsonPayload,
  decodeMessageFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { buildSeedClaim } from '@impz/testing/stand-in/build-seed-claim';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { createBackgroundWork, toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { createTransactions } from '../../core/tables/create-transactions';
import { buildRefused, isRefused } from '../../core/tables/refused';
import type { ImpID } from '../../core/tables/types';
import type { Check } from '../../core/write-imp/ask';
import { readImpWorkIds } from '../../impd/read-imp-work-ids';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import { readImpByName, updateImpActivity } from '../../platform/db/list-imps';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { waitForOutcome } from '../../test-utils/imps/wait-for-outcome';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedImpBeforeColdBoots } from '../../test-utils/platform/seed-imp-before-cold-boots';
import { seedImpTrustPending } from '../../test-utils/platform/seed-imp-trust-pending';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { buildStubMounts } from '../../test-utils/vm/build-stub-mounts';
import { buildStubUidProcesses } from '../../test-utils/vm/build-stub-uid-processes';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startHoldingVsock } from '../../test-utils/vm/start-holding-vsock';
import { startStubInnerAgent } from '../../test-utils/vm/start-stub-inner-agent';
import { startStubSessionAgent } from '../../test-utils/vm/start-stub-session-agent';
import { createJails } from '../../vm/backends/firecracker/create-jails';
import { readVmIdentity, writeVmIdentity } from '../../vm/sleep/vm-identity';

async function setupTest(
  options: Pick<TestImpdOptions, 'env' | 'frozenClockMs'> & {
    readonly imps?: NonNullable<TestImpdOptions['boundaries']>['imps'];
  } = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const chrootBase = mkdtempSync(join(tmpdir(), 'imp-runtime-jail-'));

  stack.defer(() => {
    rmSync(chrootBase, { recursive: true, force: true });
  });

  const processes = buildStubUidProcesses();
  const mounts = buildStubMounts();

  const jails = createJails({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase,
    run: mounts.run,
    readMounts: mounts.readMounts,
    ...processes.deps,
  });

  const execClock = createFakeClock();

  const harness = await startTestImpd(stack, {
    ...options,
    jails,
    boundaries: { imps: { execStartTimer: execClock.schedule, ...options.imps } },
  });

  return Object.assign(harness, { stack, chrootBase, processes, execClock });
}

test.each(
  (['now', 'wait', 'wake'] as const).flatMap((mode) => [
    { mode, visibility: 'visible', isHidden: false },
    { mode, visibility: 'hidden', isHidden: true },
  ]),
)('it refuses a $visibility claimed running guest on the fast path in $mode mode', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const caller = buildMockPrincipal({ kind: 'tailnet', revokedBy: [] });
  const target = { kind: 'name', name: 'reed', caller } as const;
  const options = { mode: row.mode, countAs: 'exec' } as const;

  const missing = {
    code: 'NOT_FOUND',
    message: 'imp reed not found',
    data: { kind: 'imp', name: 'reed' },
  };

  await expect(ctx.imps.openGuest(target, options)).rejects.toMatchObject(missing);

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  const claim = {
    token: owner.buildToken('work-item'),
    ownerMay: 'keep',
    isHidden: row.isHidden,
    refusal: buildRefused('MOVING', 'Held by another operation.', { retryAfterS: 30 }),
  } as const;

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const written = await core.transact((trx) => core.imps.claimImp(trx, held, 'impd', claim));

    invariant(!isRefused(written));
  });

  const refusal = {
    code: 'MOVING',
    message: 'Held by another operation.',
    data: { retryAfterS: 30 },
  };

  const expected = row.isHidden ? missing : refusal;

  await expect(ctx.imps.openGuest(target, options)).rejects.toMatchObject(expected);

  await expect(ctx.imps.openGuest({ kind: 'name', name: 'reed' }, options)).rejects.toMatchObject(
    refusal,
  );

  expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
});

test.each(['now', 'wait', 'wake'] as const)(
  'it refuses a use of a running guest in %s mode when the target’s check refuses the imp as it is now',
  async (mode) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'reed', labels: { team: 'web' } });

    const open = ctx.imps.openGuest(
      {
        kind: 'resolved',
        imp: { id: imp.id, name: 'old-name', project: null },
        by: (_trx, current) =>
          Promise.resolve(buildRefused('FORBIDDEN', 'Not for you.', { labels: current.labels })),
      },
      { mode, countAs: 'exec' },
    );

    await expect(open).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Not for you.',
      data: { labels: { team: 'web' } },
    });

    expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
  },
);

test.each([
  { call: 'sleep', step: 'wake' },
  { call: 'stop', step: 'boot' },
] as const)(
  'it refuses a use whose check starts to refuse during a $step, and leaves the guest running',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'reed' });

    await ctx.client.imps[row.call]({ name: 'reed' });

    const start = ctx.fake.hold(row.step);

    onTestFinished(start.release);

    const answer: { refusal: Awaited<ReturnType<Check>> } = { refusal: null };

    const open = toSettledResult(
      ctx.imps.openGuest(
        {
          kind: 'resolved',
          imp: { id: imp.id, name: 'reed', project: null },
          by: () => Promise.resolve(answer.refusal),
        },
        { mode: 'wake', countAs: 'exec' },
      ),
    );

    await start.reached;

    answer.refusal = buildRefused('FORBIDDEN', 'Not now.');

    start.release();

    const settled = await open;
    const view = await ctx.client.imps.get({ name: 'reed' });

    expect({
      settled,
      state: view.state,
      uses: ctx.imps.tracker.count(imp.id, 'exec'),
    }).toMatchObject({
      settled: { status: 'rejected', reason: { code: 'FORBIDDEN' } },
      state: 'running',
      uses: 0,
    });
  },
);

test('it refuses a use whose caller is held to less by the time the guest is awake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await ctx.client.imps.sleep({ name: 'reed' });

  const wake = ctx.fake.hold('wake');

  onTestFinished(wake.release);

  const right = { isHeld: true };

  const open = toSettledResult(
    ctx.imps.openGuest(
      {
        kind: 'resolved',
        imp: { id: imp.id, name: 'reed', project: null },
        caller: buildMockPrincipal({ kind: 'tailnet', revokedBy: [] }),
        checkHeld: () => {
          if (!right.isHeld) {
            throw new ImpdError('FORBIDDEN', { message: 'Not now.' });
          }
        },
      },
      { mode: 'wake', countAs: 'exec' },
    ),
  );

  await wake.reached;

  right.isHeld = false;

  wake.release();

  const settled = await open;

  expect({ settled, uses: ctx.imps.tracker.count(imp.id, 'exec') }).toMatchObject({
    settled: { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    uses: 0,
  });
});

test('it answers NOT_FOUND for a hidden claimed guest to a target with a check', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const written = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: true,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(written));
  });

  const open = ctx.imps.openGuest(
    {
      kind: 'resolved',
      imp: { id: imp.id, name: 'reed', project: null },
      by: () => Promise.resolve(null),
    },
    { mode: 'wake', countAs: 'exec' },
  );

  await expect(open).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'reed' },
  });
});

test.each(['wait', 'wake'] as const)(
  'it refuses a use in %s mode when a claim lands while it waits for the turn',
  async (mode) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    const imp = await createReadyImp(ctx.client, { name: 'reed' });

    const core = ctx.impd.tableCore;
    const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    onTestFinished(() => {
      release.resolve();
    });

    const turn = ctx.imps.withImpId(imp.id, async (held) => {
      invariant(held);

      entered.resolve();

      await release.promise;

      const written = await core.transact((trx) =>
        core.imps.claimImp(trx, held, 'impd', {
          token: owner.buildToken('work-item'),
          ownerMay: 'keep',
          isHidden: false,
          refusal: buildRefused('MOVING', 'Held by another operation.'),
        }),
      );

      invariant(!isRefused(written));
    });

    await entered.promise;

    const open = ctx.imps.openGuest({ kind: 'name', name: 'reed' }, { mode, countAs: 'exec' });
    const result = expect(open).rejects.toMatchObject({ code: 'MOVING' });

    await waitFor(() => {
      expect(ctx.imps.countTurnQueue(imp.id)).toBeGreaterThan(0);
    });

    release.resolve();

    await turn;
    await result;

    expect(ctx.imps.tracker.count(imp.id, 'exec')).toBe(0);
  },
);

test('it refuses a removal-only claim while the owner is booting a stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await ctx.client.imps.stop({ name: imp.name });

  const id = toTagged<ImpID>(imp.id);
  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('run');
  const refusal = buildRefused('MOVING', 'The imp is held.');

  await ctx.imps.withImpId(id, async (held) => {
    invariant(held);

    const written = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', { token, ownerMay: 'run', isHidden: false, refusal }),
    );

    invariant(!isRefused(written));
  });

  const gate = ctx.fake.hold('boot');

  onTestFinished(() => {
    gate.release();
  });

  const boot = ctx.imps.openGuest(
    { kind: 'name', name: imp.name },
    { mode: 'wake', countAs: 'exec', token },
  );

  await Promise.race([gate.reached, boot]);

  const replacement = await core.transact((trx) =>
    core.imps.writeImp(
      trx,
      { id, by: 'impd', token },
      {
        claim: { token: owner.buildToken('remove'), ownerMay: 'remove', isHidden: true, refusal },
      },
    ),
  );

  gate.release();

  const guest = await boot;

  guest.end();

  const [row] = await core.imps.listImps('all');

  expect({ replacement, state: row?.state, ownerMay: row?.claim?.ownerMay }).toStrictEqual({
    replacement: expect.objectContaining({ code: 'BUSY' }),
    state: 'running',
    ownerMay: 'run',
  });
});

test.each([
  { name: 'allows a write with the still-current token', guarded: false },
  { name: 'refuses a write when the live VM no longer matches', guarded: true },
])('it $name after a recovery callback waits through a stop', async (scenario) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  const core = ctx.impd.tableCore;
  const clock = createFakeClock();
  const entered = Promise.withResolvers<void>();
  const act = Promise.withResolvers<void>();

  const stopping = new AbortController();

  const background = createBackgroundWork({
    onError: (error) => {
      throw error;
    },
  });

  const answers: unknown[] = [];

  onTestFinished(async () => {
    act.resolve();
    stopping.abort();

    await background.stop(1000);
  });

  const refusal = buildRefused('VM_CHANGED', 'The VM has changed since recovery began.');

  const owner = core.openClaims({
    feature: 'fixture',
    recover: async (snapshot, key) => {
      entered.resolve();

      await act.promise;

      const token = owner.buildToken(key);

      await ctx.imps.withImpId(
        snapshot.id,
        async (held) => {
          invariant(held);

          const checkVM: Check = (_trx, live) => {
            const result = live.vmID === snapshot.vmID ? null : refusal;

            return Promise.resolve(result);
          };

          const result = await core.transact((trx) =>
            core.imps.writeImp(
              trx,
              {
                id: snapshot.id,
                token,
                by: scenario.guarded ? checkVM : 'impd',
              },
              { labels: { recovered: 'yes' } },
            ),
          );

          answers.push({
            snapshot: { state: snapshot.state, vmID: snapshot.vmID },
            held: { state: held.state, vmID: held.vmId },
            refusal: isRefused(result) ? result : null,
          });
        },
        { token },
      );
    },
  });

  const token = owner.buildToken('recover');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'The imp is held.'),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const startup = core.recoverClaims({
    clock,
    stopping: stopping.signal,
    background,
    readBusy: readImpWorkIds,
  });

  await entered.promise;

  clock.advance(30_000);

  await startup;

  await ctx.imps.withImpId(
    imp.id,
    async (held) => {
      invariant(held);

      await ctx.imps.haltImp(held, 'forced');
    },
    { token },
  );

  act.resolve();

  await waitFor(() => {
    expect(answers).toStrictEqual([
      {
        snapshot: { state: 'running', vmID: expect.any(String) },
        held: { state: 'stopped', vmID: null },
        refusal: scenario.guarded ? refusal : null,
      },
    ]);
  });

  const [current] = await core.imps.listImps('all');

  const labels = scenario.guarded ? {} : { recovered: 'yes' };

  expect(current?.labels).toStrictEqual(labels);
});

test('it lets only the removal claim owner remove its stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await ctx.client.imps.stop({ name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('handed-over');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'remove',
        isHidden: true,
        refusal: buildRefused('MOVED', 'Another host owns this imp.'),
      }),
    );

    invariant(!isRefused(result));
  });

  await expect(ctx.imps.destroyImpId(imp.id)).rejects.toMatchObject({ code: 'MOVED' });

  await ctx.imps.destroyImpId(imp.id, token);

  const left = await core.imps.listImps('all');

  expect(left).toStrictEqual([]);
});

test('it skips an idle sleep of an imp held after the idle loop looked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.impd.tableCore.transact((trx) =>
    ctx.impd.tableCore.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd' },
      { awakeUntilMs: ctx.now() + 60_000 },
    ),
  );

  const outcome = await ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  expect(outcome).toBe('skipped');
});

test('it skips a governor sleep of an imp held after the governor looked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.impd.tableCore.transact((trx) =>
    ctx.impd.tableCore.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd' },
      { awakeUntilMs: ctx.now() + 60_000 },
    ),
  );

  const outcome = await ctx.imps.trySleepImp(imp.id, 'budget', { by: 'governor' });

  expect(outcome).toBe('skipped');
});

test('it skips an idle sleep of an imp active since the idle loop looked', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const seenActiveAt = imp.lastActiveAt.getTime();

  await updateImpActivity(ctx.db, imp.id, new Date(seenActiveAt + 1000));

  const outcome = await ctx.imps.trySleepImp(imp.id, 'idle', { by: 'idle', seenActiveAt });

  expect(outcome).toBe('skipped');
});

test('it sleeps an imp for the governor however recently it was active', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await updateImpActivity(ctx.db, imp.id, new Date(imp.lastActiveAt.getTime() + 1000));

  const outcome = await ctx.imps.trySleepImp(imp.id, 'budget', { by: 'governor' });

  expect(outcome).toBe('slept');
});

test('it reports a governor sleep whose snapshot fails as failed, and logs why', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.queue('sleep', 'fail');

  const lines = captureImpdLogs();

  const outcome = await ctx.imps.trySleepImp(imp.id, 'budget', { by: 'governor' });

  expect(outcome).toBe('failed');
  expect(lines).toStrictEqual(['WARNING impd.imps imp=dev could not sleep: snapshot failed']);
});

test('it skips a background sleep of an imp with an open connection', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const release = ctx.imps.tracker.open(imp.id, 'proxy');

  onTestFinished(release);

  const outcome = await ctx.imps.trySleepImp(imp.id, 'budget', { by: 'governor' });

  expect(outcome).toBe('skipped');
});

test('it skips a background sleep of an imp whose lock is taken', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const holding = ctx.imps.withImp({ kind: 'name', name: 'dev' }, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(imp.id)).toBeTrue();
  });

  const outcome = await ctx.imps.trySleepImp(imp.id, 'budget', { by: 'governor' });

  gate.resolve();

  await holding;

  expect(outcome).toBe('skipped');
});

test('it waits for a young guest to reach the minimum uptime before it sleeps it', async () => {
  const ctx = await setupTest({
    env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '300' },
    frozenClockMs: Date.parse('2026-10-09T12:00:00Z'),
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.setGuestUptime(100);

  const asleep = await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const waitedMs = ctx.logs
    .map((line) => /waited (?<ms>\d+)ms for a young guest/u.exec(line)?.groups?.['ms'])
    .find((durationMs) => durationMs !== undefined);

  expect(asleep.state).toBe('sleeping');
  expect(waitedMs).toBe('200');
});

test('it gives way to a request while an idle sleep waits for a young guest', async () => {
  const ctx = await setupTest({ env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000' } });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.setGuestUptime(0);

  const sleeping = ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  await waitFor(() => {
    expect(ctx.imps.isWaitingForYoungGuest(imp.id)).toBeTrue();
  });

  const request = ctx.imps.openGuest(
    { kind: 'name', name: 'dev' },
    {
      countAs: 'proxy',
      mode: 'wake',
      isRequest: true,
    },
  );

  const settled = await waitForOutcome(sleeping, 2000);
  const outcome = await sleeping;
  const running = await request;

  onTestFinished(running.end);

  expect(settled).toBe('done');
  expect(outcome).toBe('skipped');
  expect(running.imp.state).toBe('running');
  expect(running.wokeMs).toBeNull();
  expect(ctx.logs).toContain('INFO impd.imps imp=dev sleep (idle) gave way: the imp turned busy');
});

test('it gives way to a hold while an idle sleep waits for a young guest', async () => {
  const ctx = await setupTest({ env: { IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000' } });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.setGuestUptime(0);

  const sleeping = ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  await waitFor(() => {
    expect(ctx.imps.isWaitingForYoungGuest(imp.id)).toBeTrue();
  });

  await ctx.impd.tableCore.transact((trx) =>
    ctx.impd.tableCore.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd' },
      { awakeUntilMs: ctx.now() + 60_000 },
    ),
  );

  const settled = await waitForOutcome(sleeping, 2000);
  const outcome = await sleeping;
  const after = await readImpByName(ctx.db, 'dev');

  expect(settled).toBe('done');
  expect(outcome).toBe('skipped');
  expect(after?.state).toBe('running');
  expect(ctx.logs).toContain('INFO impd.imps imp=dev sleep (idle) gave way: the imp turned busy');
});

test('it sleeps young guests at once when the governor makes room for a boot', async () => {
  const ctx = await setupTest({
    env: {
      IMP_RAM_BUDGET_MIB: '1000',
      IMP_DEFAULT_MEMORY_MIB: '256',
      IMP_BOOT_RESERVE_PERCENT: '100',
      IMP_SLEEP_MIN_GUEST_UPTIME_MS: '600000',
    },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'b' });
  await ctx.imps.createImp({ name: 'c' });

  ctx.fake.setGuestUptime(0);

  const admitted = await waitForOutcome(ctx.imps.createImp({ name: 'big', memoryMib: 720 }), 2000);
  const imps = await ctx.imps.listImps();

  expect(admitted).toBe('done');

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([
    ['a', 'sleeping'],
    ['b', 'sleeping'],
    ['big', 'running'],
    ['c', 'sleeping'],
  ]);

  expect(ctx.logs).not.toSatisfyAny((line: string) => line.includes('for a young guest'));
});

test('it sleeps held and connected imps when impd stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.impd.tableCore.transact((trx) =>
    ctx.impd.tableCore.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(imp.id), by: 'impd' },
      { awakeUntilMs: ctx.now() + 60_000 },
    ),
  );

  const release = ctx.imps.tracker.open(imp.id, 'exec');

  onTestFinished(release);

  await ctx.imps.sleepAllImps();

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');
});

test('it counts a tunnel as a tunnel, not an exec, from before its wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const gate = ctx.fake.hold('boot');

  ctx.fake.queue('boot', 'fail');

  const dial = ctx.imps.openDial('dev', { network: 'tcp', address: '127.0.0.1:5432' }, 'tunnel');

  await gate.reached;

  const tunnels = ctx.imps.tracker.count(imp.id, 'tunnel');
  const execs = ctx.imps.tracker.count(imp.id, 'exec');

  gate.release();

  await expect(dial).rejects.toThrow('boot failed');

  expect(tunnels).toBe(1);
  expect(execs).toBe(0);
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it waits for a boot under way and sleeps that imp when impd stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const gate = ctx.fake.hold('boot');
  const starting = ctx.imps.startImp({ kind: 'name', name: 'dev' });

  await gate.reached;

  const stopping = ctx.imps.sleepAllImps();

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  gate.release();

  await Promise.all([starting, stopping]);

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');
});

test('it refuses a boot once impd is stopping', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });
  await ctx.imps.sleepAllImps();

  await expect(ctx.imps.startImp({ kind: 'name', name: 'dev' })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping',
  });
});

test('it neither hangs nor wakes anything when a governor pass meets impd stopping', async () => {
  const ctx = await setupTest({
    env: { IMP_RAM_BUDGET_MIB: '500', IMP_DEFAULT_MEMORY_MIB: '256' },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'b' });

  const gate = ctx.fake.hold('sleep');
  const enforcing = ctx.governor.enforce();
  const stopping = ctx.imps.sleepAllImps();

  await gate.reached;

  gate.release();

  const enforced = await waitForOutcome(enforcing, 10_000);
  const stopped = await waitForOutcome(stopping, 10_000);
  const imps = await ctx.imps.listImps();

  expect(enforced).toBe('done');
  expect(stopped).toBe('done');
  expect(imps.map((imp) => imp.state)).toStrictEqual(['sleeping', 'sleeping']);
});

test('it refuses a create once impd is stopping, and leaves no imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.sleepAllImps();

  await expect(ctx.imps.createImp({ name: 'late' })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is stopping',
  });

  const late = await readImpByName(ctx.db, 'late');

  expect(late).toBeUndefined();
});

test('it removes the imp once a create under way when its destroy was issued has booted', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const gate = ctx.fake.hold('boot');
  const creating = ctx.imps.createImp({ name: 'dev' });

  await gate.reached;

  const found = await readImpByName(ctx.db, 'dev');

  invariant(found);

  const destroying = ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(found.id)).toBe(2);
  });

  gate.release();

  const created = await creating;

  await destroying;

  const left = await readImpByName(ctx.db, 'dev');

  expect(created.state).toBe('running');
  expect(left).toBeUndefined();
  expect(ctx.fake.alive.size).toBe(0);
});

test('it removes a running imp whose VM takes long to exit on the first call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);

  // Firecracker takes this long to free many GiB of guest memory, past the
  // scans in which a process that still runs counts as surviving its kills.
  ctx.processes.exitSlowly(4242, 200);

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const left = await readImpByName(ctx.db, 'dev');

  expect(left).toBeUndefined();
});

test('it lists the imps while a removal waits for its VM to exit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);
  ctx.processes.exitSlowly(4242, 200);

  const pause = ctx.processes.holdPause(100);
  const removing = ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await Promise.race([pause.reached, removing]);

  const listed = await ctx.imps.listImps();

  pause.release();

  await removing;

  expect(listed).toPartiallyContain({ name: 'dev', state: 'running' });
});

test('it refuses a unix socket dial on an agent from before 0.6.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.5.0' });

  await expect(
    ctx.imps.openDial('dev', { network: 'unix', address: '/run/docker.sock' }, 'ssh'),
  ).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });
});

test('it sends a tcp dial to an agent from before 0.6.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.5.0' });

  const agent = await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    },
    { stack: ctx.stack },
  );

  const stream = await ctx.imps.openDial('dev', { network: 'tcp', address: '127.0.0.1:80' }, 'ssh');

  stream.close();

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'dial', network: 'tcp', address: '127.0.0.1:80' },
  ]);
});

test("it keeps a builder exec open past 10 s for its agent's start", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const requested = Promise.withResolvers<Socket>();

  await startStubAgent(
    paths.vsockSocket,
    (socket) => {
      requested.resolve(socket);
    },
    { stack: ctx.stack },
  );

  const opening = ctx.imps.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  const socket = await requested.promise;

  ctx.execClock.advance(10_001);
  socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));

  const stream = await opening;

  ctx.stack.defer(() => {
    stream.close();
  });

  expect(stream.pid).toBe(9);
});

test('it gives up a builder exec when its agent sends no start within 30 s', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const requested = Promise.withResolvers<void>();

  await startStubAgent(
    paths.vsockSocket,
    () => {
      requested.resolve();
    },
    { stack: ctx.stack },
  );

  const opening = ctx.imps.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    { argv: ['docker', 'build', '.'], tty: false },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  await requested.promise;

  ctx.execClock.advance(30_000);

  await expect(opening).rejects.toThrow(/sent no exec start within 30000 ms$/u);
});

test('it lets a builder exec and a plain exec each wait 9 s for its agent to answer the connection', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const helper = await ctx.imps.createImp({ name: 'helper', kind: 'builder' });
  const imp = await ctx.imps.createImp({ name: 'dev' });

  const vsocks = await Promise.all(
    [helper, imp].map((record) =>
      startHoldingVsock(buildTestVmPaths(ctx.dataDir, record.id).vsockSocket, {
        connections: 1,
        stack: ctx.stack,
      }),
    ),
  );

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const builder = ctx.imps.openBuilderExec(
    { id: helper.id, name: helper.name, project: null },
    { argv: ['docker', 'info'], tty: false },
    buildSeedClaim(helper.id, helper.name, 'builder').token,
  );

  const plain = ctx.imps.openExec('dev', { argv: ['true'], tty: false }, undefined);
  const settled = Promise.allSettled([builder, plain]);

  const held = await Promise.all(vsocks.map((vsock) => vsock.connected));

  jest.advanceTimersByTime(9000);

  for (const socket of held.flat()) {
    socket.write('OK 1\n');
    socket.write(encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 }));
  }

  const results = await settled;
  const builderStream = await builder;
  const plainStream = await plain;

  builderStream.close();
  plainStream.close();

  expect(results).toStrictEqual([
    { status: 'fulfilled', value: expect.objectContaining({ pid: 9 }) },
    { status: 'fulfilled', value: expect.objectContaining({ pid: 9 }) },
  ]);
});

test('it names the imp, the op and the stage when a builder exec waits 10 s for its agent in vain', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const vsock = await startHoldingVsock(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    connections: 1,
    stack: ctx.stack,
  });

  jest.useFakeTimers();

  onTestFinished(() => {
    jest.useRealTimers();
  });

  const opening = ctx.imps.openBuilderExec(
    { id: imp.id, name: imp.name, project: null },
    {
      argv: ['docker', 'build', '.'],
      tty: false,
    },
    buildSeedClaim(imp.id, imp.name, 'builder').token,
  );

  const settled = Promise.allSettled([opening]);

  await vsock.connected;

  jest.advanceTimersByTime(10_000);

  const [opened] = await settled;

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'BAD_GATEWAY',
      message: expect.stringMatching(
        /^dev: the agent connection for docker failed: (?:vsock handshake timed out|agent connection timed out after 10000 ms) \((?:the dial was )?at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });

  expect(
    logs.filter((line) => line.includes('the agent connection for docker failed')),
  ).toStrictEqual([
    'WARNING impd.imps imp=dev the agent connection for docker failed at the awaiting-ok stage after 10000 ms',
  ]);
});

test('it names the imp, the op and the stage when a builder exec cannot connect to its agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev', kind: 'builder' });

  const path = buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket;

  const server = createServer((socket) => {
    socket.end('FAILURE\n');
  });

  mkdirSync(dirname(path), { recursive: true });

  await new Promise<void>((resolve) => {
    server.listen(path, resolve);
  });

  ctx.stack.defer(() => {
    server.close();
  });

  const [opened] = await Promise.allSettled([
    ctx.imps.openBuilderExec(
      { id: imp.id, name: imp.name, project: null },
      {
        argv: ['docker', 'build', '.'],
        tty: false,
      },
      buildSeedClaim(imp.id, imp.name, 'builder').token,
    ),
  ]);

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      code: 'BAD_GATEWAY',
      message: expect.stringMatching(
        /^dev: the agent connection for docker failed: vsock handshake refused: "FAILURE" \(at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });
});

test('it never idle-sleeps an image builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const builder = await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

  const outcome = await ctx.imps.trySleepImp(builder.id, 'idle', {
    by: 'idle',
    seenActiveAt: ctx.now() + 60_000,
  });

  expect(outcome).toBe('skipped');
});

test('it never sleeps an image builder for the governor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const builder = await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });
  const outcome = await ctx.imps.trySleepImp(builder.id, 'budget', { by: 'governor' });

  expect(outcome).toBe('skipped');
});

test('it refuses a dial into an image builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

  await expect(
    ctx.imps.openDial('imp-build-x', { network: 'tcp', address: '127.0.0.1:80' }, 'ssh'),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('it refuses to find the agent of an image builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

  await expect(ctx.imps.readAgent({ kind: 'name', name: 'imp-build-x' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'imp-build-x is an image builder that impd made for one build; only remove reaches it',
  });
});

test('it shows the inner container of an awake imp as its agent last reported it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startStubInnerAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3, lastError: 'start inner init: exit status 1' },
    stack: ctx.stack,
  });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown.inner).toStrictEqual({
    up: false,
    restarts: 3,
    lastError: 'start inner init: exit status 1',
  });
});

test('it shows no inner container once the agent stops answering', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubInnerAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3 },
    stack: ctx.stack,
  });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await ctx.impd.idle.runCheck();

  agent.close();

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown).not.toContainKey('inner');
});

test('it shows no inner container from before a sleep once the imp wakes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const agent = await startStubInnerAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    inner: { up: false, restarts: 3 },
    stack: ctx.stack,
  });

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await ctx.impd.idle.runCheck();

  agent.close();

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const awake = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(awake.state).toBe('running');
  expect(awake).not.toContainKey('inner');
});

test('it shows no inner container for an agent from before 0.14.0', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const isPing = decodeMessageFrame(RequestSchema, request).op === 'ping';

      // plain JSON: the schema's encoder writes boot_steps and sessions, which 0.13.0 never sent
      const answer = isPing
        ? { ok: true, version: '0.13.0' }
        : { tcp_established: 0, exec_sessions: 0, load1: 0 };

      socket.end(encodeJsonFrame(FRAME_TYPES.response, answer));
    },
    { stack: ctx.stack },
  );

  const record = await readImpByName(ctx.db, 'dev');

  invariant(record);

  await ctx.impd.idle.runCheck();

  const shown = await ctx.imps.toApi(record);

  expect(shown).not.toContainKey('inner');
});

test('it installs the broker CA within the wake a warm move left it to', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, 'dev', 'gh');

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await seedImpTrustPending(ctx, imp.id);

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(ctx.bundleInstalls).toHaveLength(1);
});

test('it clears the pending CA install in the wake that does it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await seedImpTrustPending(ctx, imp.id);

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const record = await readImpByName(ctx.db, 'dev');

  expect(record?.isTrustPending).toBeFalse();
});

test('it wakes the imp, and logs why, when the pending broker CA install cannot be cleared', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await seedImpTrustPending(ctx, imp.id);

  await runSql(
    ctx.db,
    `CREATE TRIGGER refuse_trust_claim BEFORE UPDATE OF trust_pending ON imps
    WHEN NEW.trust_pending = 0 BEGIN SELECT RAISE(ABORT, 'trust claims refused'); END`,
  );

  const lines = captureImpdLogs();

  const woken = await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(woken.state).toBe('running');

  expect(lines).toContain(
    'WARNING impd.imps imp=dev broker did not finish its part of the start: trust claims refused',
  );
});

test('it installs no broker CA in a wake with no install pending', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });

  await seedGrant(ctx, 'dev', 'gh');

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(ctx.bundleInstalls).toBeEmpty();
});

test('#readAgent refuses a caller whose credential is gone, as a follow does on each reopen', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });
  const reading = ctx.impd.imps.readAgent({ kind: 'name', name: 'dev', caller });

  await expect(reading).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('it stamps the activity and the cold boot of a created imp with the clock', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const imp = await readImpByName(ctx.db, 'dev');
  const boots = await listColdBoots(ctx.db, created.id);

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12)));

  expect(boots.map((boot) => boot.at)).toStrictEqual([
    new Date(Date.UTC(2026, 9, 9, 12)).toISOString(),
  ]);
});

test('it stamps the activity of a recorded request with the clock', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  ctx.advance(30_000);

  const guest = await ctx.imps.openGuest(
    { kind: 'name', name: 'dev' },
    { countAs: 'proxy', mode: 'wake', isRequest: true },
  );

  onTestFinished(guest.end);

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12) + 30_000));
});

test('it stamps the activity and the boot of a wake with the clock', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  await seedImpBeforeColdBoots(ctx, created.id);

  ctx.advance(60_000);

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');
  const boots = await listColdBoots(ctx.db, created.id);

  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12) + 60_000));

  expect(boots.map((boot) => [boot.cause, boot.at])).toStrictEqual([
    ['unknown', new Date(Date.UTC(2026, 9, 9, 12) + 60_000).toISOString()],
  ]);
});

test('it stamps the activity of an exec with the clock', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 9, 9, 12) });

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  await startStubSessionAgent(buildTestVmPaths(ctx.dataDir, created.id).vsockSocket, {
    stack: ctx.stack,
  });

  ctx.advance(45_000);

  const exec = await ctx.imps.openExec('dev', { argv: ['true'], tty: false });
  const opened = await readImpByName(ctx.db, 'dev');

  ctx.advance(7000);
  exec.close();

  const imp = await readImpByName(ctx.db, 'dev');

  expect(opened?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12) + 45_000));
  expect(imp?.lastActiveAt).toStrictEqual(new Date(Date.UTC(2026, 9, 9, 12) + 52_000));
});

test('it accepts no guest client of a sleeping imp, and leaves it asleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const accept = ctx.imps.openAccept({ kind: 'resolved', imp }, 'listener1', 1, 'ssh');

  await expect(accept).rejects.toMatchObject({ code: 'INVALID_STATE' });

  const after = await readImpByName(ctx.db, 'dev');

  expect(after?.state).toBe('sleeping');
});

test('#openGuest counts a request before reading its resolved target and blocks a later idle sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'trail' });

  const imp = await readImpByName(ctx.db, 'trail');

  invariant(imp);

  const opening = ctx.imps.openGuest(
    { kind: 'resolved', imp },
    {
      countAs: 'proxy',
      mode: 'wake',
      isRequest: true,
    },
  );

  const reserved = ctx.imps.tracker.count(imp.id, 'proxy');

  const outcome = await ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  const guest = await opening;

  onTestFinished(guest.end);

  expect(reserved).toBe(1);
  expect(outcome).toBe('skipped');
  expect(guest.wokeMs).toBeNull();
});

test('#openGuest wakes the guest again when an idle sleep got there first', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'ridge' });

  const imp = await readImpByName(ctx.db, 'ridge');

  invariant(imp);

  const gate = ctx.fake.hold('sleep');

  onTestFinished(gate.release);

  const sleeping = ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  await gate.reached;

  const opening = ctx.imps.openGuest(
    { kind: 'resolved', imp },
    {
      countAs: 'proxy',
      isRequest: true,
      mode: 'wake',
    },
  );

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const pending = ctx.imps.tracker.count(imp.id);

  gate.release();

  const outcome = await sleeping;
  const guest = await opening;

  onTestFinished(guest.end);

  expect(outcome).toBe('slept');
  expect(pending).toBe(1);
  expect(guest.imp.state).toBe('running');
  expect(guest.imp.vmId).not.toBe(imp.vmId);
  expect(guest.wokeMs).not.toBeNull();
  expect(ctx.imps.tracker.count(imp.id)).toBe(1);
});

test('#openGuest releases only the cancelled waiter while a turn is held', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'ember' });

  const imp = await readImpByName(ctx.db, 'ember');

  invariant(imp);

  const target = { kind: 'resolved', imp } as const;

  const first = await ctx.imps.openGuest(target, { countAs: 'exec', mode: 'wake' });

  onTestFinished(first.end);

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const held = ctx.imps.withImp(target, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(imp.id)).toBeTrue();
  });

  const controller = new AbortController();

  const opening = ctx.imps.openGuest(target, {
    countAs: 'exec',
    mode: 'wait',
    signal: controller.signal,
  });

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const pending = ctx.imps.tracker.count(imp.id);

  controller.abort(new Error('caller left'));

  await expect(opening).rejects.toThrow('caller left');

  const left = ctx.imps.tracker.count(imp.id);
  const depth = ctx.imps.countTurnQueue(imp.id);

  gate.resolve();

  await held;

  expect(pending).toBe(2);
  expect(left).toBe(1);
  expect(depth).toBe(1);
});

test('#openGuest releases a use with its VM and ignores a duplicate close after a restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'pond' });

  const imp = await readImpByName(ctx.db, 'pond');

  invariant(imp);

  const target = { kind: 'resolved', imp } as const;

  const first = await ctx.imps.openGuest(target, { countAs: 'ssh', mode: 'wake' });

  await ctx.imps.stopImp(target);

  const afterStop = ctx.imps.tracker.count(imp.id);

  const next = await ctx.imps.openGuest(target, { countAs: 'ssh', mode: 'wake' });

  onTestFinished(next.end);

  first.end();
  first.end();

  expect(afterStop).toBe(0);
  expect(next.imp.vmId).not.toBe(first.imp.vmId);
  expect(ctx.imps.tracker.count(imp.id, 'ssh')).toBe(1);
});

test('#openGuest releases a disconnected request without stopping its boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'copper' });

  const imp = await readImpByName(ctx.db, 'copper');

  invariant(imp);

  const target = { kind: 'resolved', imp } as const;

  await ctx.imps.stopImp(target);

  const gate = ctx.fake.hold('boot');

  onTestFinished(gate.release);

  const controller = new AbortController();

  const opening = ctx.imps.openGuest(target, {
    countAs: 'proxy',
    mode: 'wake',
    isRequest: true,
    signal: controller.signal,
  });

  await gate.reached;

  controller.abort(new Error('client left'));

  const during = ctx.imps.tracker.count(imp.id);

  gate.release();

  await expect(opening).rejects.toThrow('client left');

  const fresh = await readImpByName(ctx.db, imp.name);

  expect(during).toBe(0);
  expect(fresh?.state).toBe('running');
});

test('#openGuest stamps the end of a request once and keeps it across a late idle sample', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 11, 9, 12) });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'beach' });

  const imp = await readImpByName(ctx.db, 'beach');

  invariant(imp);

  ctx.advance(1000);

  const guest = await ctx.imps.openGuest(
    { kind: 'resolved', imp },
    {
      mode: 'wake',
      countAs: 'proxy',
      isRequest: true,
    },
  );

  const opened = await readImpByName(ctx.db, imp.name);

  ctx.advance(1000);

  const ended = new Date(ctx.now());

  guest.end();
  ctx.advance(1000);
  guest.end();

  await updateImpActivity(ctx.db, imp.id, imp.lastActiveAt);

  const fresh = await readImpByName(ctx.db, imp.name);

  const outcome = await ctx.imps.trySleepImp(imp.id, 'idle', {
    by: 'idle',
    seenActiveAt: imp.lastActiveAt.getTime(),
  });

  expect(opened?.lastRequestAt).toStrictEqual(new Date(ended.getTime() - 1000));
  expect(fresh?.lastRequestAt).toStrictEqual(ended);
  expect(fresh?.lastActiveAt).toStrictEqual(ended);
  expect(outcome).toBe('skipped');
});

test('#openGuest releases the count after a revoked credential fails its check', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'paint' });

  const imp = await readImpByName(ctx.db, 'paint');

  invariant(imp);

  const caller = buildMockPrincipal({ credentialId: 'removed', revokedBy: ['removed'] });

  const opening = ctx.imps.openGuest(
    { kind: 'resolved', imp, caller },
    { countAs: 'ssh', mode: 'wake' },
  );

  await expect(opening).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('#openGuest never queues an uncounted observation behind a busy turn', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'reed' });

  const imp = await readImpByName(ctx.db, 'reed');

  invariant(imp);

  const target = { kind: 'resolved', imp } as const;

  const found = await ctx.imps.withImp(target, () => ctx.imps.readAgent(target));

  expect(found.imp.id).toBe(imp.id);
  expect(found.dial).toBeNull();
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('#openGuest releases the old VM’s uses on a completed sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'frost' });

  const target = { kind: 'name', name: imp.name } as const;

  const guest = await ctx.imps.openGuest(target, { mode: 'wake', countAs: 'ssh' });

  onTestFinished(guest.end);

  await ctx.imps.sleepImp(target);

  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('#openGuest records no activity when a busy guest declines a now request', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 10, 2) });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dock' });

  const target = { kind: 'name', name: imp.name } as const;

  ctx.advance(10_000);

  const rejected = await ctx.imps.withImp(target, () =>
    ctx.imps.openGuest(target, { mode: 'now', countAs: 'proxy', isRequest: true }),
  );

  const after = await readImpByName(ctx.db, imp.name);

  expect(rejected.available).toBeFalse();
  expect(after?.lastActiveAt).toStrictEqual(imp.lastActiveAt);
  expect(after?.lastRequestAt).toBeNull();
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('#openGuest refuses to read a name inside a transaction before it can wait on its own database', async () => {
  const ctx = await setupTest();

  const transactions = createTransactions(ctx.db);

  const open = transactions.transact(() =>
    ctx.imps.openGuest({ kind: 'name', name: 'missing' }, { countAs: 'exec', mode: 'wake' }),
  );

  await expect(open).rejects.toThrow('would wait');
});

test('#openGuest refuses a nonblocking read of a free guest inside a transaction', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'poppy' });

  const imp = await readImpByName(ctx.db, 'poppy');

  invariant(imp);

  const transactions = createTransactions(ctx.db);

  const open = transactions.transact(() =>
    ctx.imps.openGuest({ kind: 'resolved', imp }, { countAs: 'proxy', mode: 'now' }),
  );

  await expect(open).rejects.toThrow('would wait');

  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test('it asks for activity and inner status together without opening a use or changing timestamps', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 1, 12) });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'linden' });
  const before = await readImpByName(ctx.db, imp.name);

  invariant(before);

  const sockets = new Map<string, Socket>();

  const uses: number[] = [];

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const operation = decodeMessageFrame(RequestSchema, request).op;

      uses.push(ctx.imps.tracker.count(imp.id));
      sockets.set(operation, socket);

      if (sockets.size === 2) {
        sockets.get('ping')?.end();
        sockets.get('activity')?.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {}));
      }
    },
    { stack: ctx.stack },
  );

  ctx.advance(2000);

  await ctx.impd.idle.runCheck();

  const after = await readImpByName(ctx.db, imp.name);

  expect(agent.received).toHaveLength(2);
  expect(uses).toStrictEqual([0, 0]);

  expect(ctx.impd.activity?.readLast(imp.id, before.vmId)).toStrictEqual({
    tcpConnections: 0,
    sessions: [],
    inner: null,
  });

  expect(after?.lastActiveAt).toStrictEqual(before.lastActiveAt);
  expect(after?.lastRequestAt).toStrictEqual(before.lastRequestAt);
});

test('it waits the full idle interval after TCP activity even when only the ping still answers', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 1, 12) });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'linden' });

  const state = { answering: true };

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      const operation = decodeMessageFrame(RequestSchema, request).op;

      if (operation === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, inner: { up: true } }),
        );
      } else if (state.answering) {
        socket.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, { tcpEstablished: 1 }));
      } else {
        socket.end();
      }
    },
    { stack: ctx.stack },
  );

  const timeoutMs = ctx.config.idleTimeoutS * 1000;

  ctx.advance(timeoutMs);

  await ctx.impd.idle.runCheck();

  state.answering = false;

  ctx.advance(timeoutMs - 1);

  await ctx.impd.idle.runCheck();

  const awake = await readImpByName(ctx.db, imp.name);

  invariant(awake);

  const last = ctx.impd.activity?.readLast(imp.id, awake.vmId);

  ctx.advance(1);

  await ctx.impd.idle.runCheck();

  const asleep = await readImpByName(ctx.db, imp.name);

  expect(awake.state).toBe('running');
  expect(last).toBeNull();
  expect(asleep?.state).toBe('sleeping');
});

test('it keeps a guest answer across a healthy status read without losing a lifecycle interruption', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.UTC(2026, 1, 12) });

  await ctx.createTestImage('base');

  const imp = await ctx.imps.createImp({ name: 'cedar' });

  const pending = Promise.withResolvers<Socket>();

  await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, request) => {
      if (decodeMessageFrame(RequestSchema, request).op === 'ping') {
        socket.end(
          encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
            ok: true,
            inner: { up: true, restarts: 2 },
          }),
        );
      } else {
        pending.resolve(socket);
      }
    },
    { stack: ctx.stack },
  );

  const pass = ctx.impd.idle.runCheck();

  const socket = await pending.promise;

  await ctx.client.imps.get({ name: imp.name });

  socket.end(encodeMessageFrame(FRAME_TYPES.response, ActivitySchema, {}));

  await pass;

  const shown = await ctx.client.imps.get({ name: imp.name });

  expect(shown.inner).toStrictEqual({ up: true, restarts: 2 });
});
