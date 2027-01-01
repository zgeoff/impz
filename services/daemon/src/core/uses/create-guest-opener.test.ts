import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { createBackgroundWork, toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { readImpWorkIds } from '../../impd/read-imp-work-ids';
import { readImpByName, updateImpActivity } from '../../platform/db/list-imps';
import { buildTargetCaller } from '../../services/access/build-target-caller';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { seedImpBeforeColdBoots } from '../../test-utils/platform/seed-imp-before-cold-boots';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { listColdBoots } from '../state/list-cold-boots';
import { createTransactions } from '../tables/create-transactions';
import { buildRefused, isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import type { Check } from '../write-imp/ask';

async function setupTest(options: Pick<TestImpdOptions, 'frozenClockMs'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, options);

  return Object.assign(harness, { stack });
}

test.each(
  (['now', 'wait', 'wake'] as const).flatMap((mode) => [
    { mode, visibility: 'visible', isHidden: false },
    { mode, visibility: 'hidden', isHidden: true },
  ]),
)('it refuses a $visibility claimed running guest on the fast path in $mode mode', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const caller = buildTargetCaller(buildMockPrincipal({ kind: 'tailnet', revokedBy: [] }));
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

test('it counts a tunnel as a tunnel, not an exec, from before its wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const gate = ctx.fake.hold('boot');

  ctx.fake.queue('boot', 'fail');

  const opening = ctx.imps.openGuest(
    { kind: 'name', name: 'dev' },
    { countAs: 'tunnel', mode: 'wake' },
  );

  await gate.reached;

  const tunnels = ctx.imps.tracker.count(imp.id, 'tunnel');
  const execs = ctx.imps.tracker.count(imp.id, 'exec');

  gate.release();

  await expect(opening).rejects.toThrow('boot failed');

  expect(tunnels).toBe(1);
  expect(execs).toBe(0);
  expect(ctx.imps.tracker.count(imp.id)).toBe(0);
});

test.each(['now', 'wait', 'wake'] as const)(
  'it refuses a use of an image builder in %s mode without its token',
  async (mode) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');
    await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder' });

    const opening = ctx.imps.openGuest(
      { kind: 'name', name: 'imp-build-x' },
      { countAs: 'ssh', mode },
    );

    await expect(opening).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        'imp-build-x is an image builder that impd made for one build; impd removes it when the build ends',
    });
  },
);

test('it refuses a caller whose credential is gone in now mode, as a follow does on each reopen', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const caller = buildTargetCaller(
    buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] }),
  );

  const reading = ctx.imps.openGuest(
    { kind: 'name', name: 'dev', caller },
    { countAs: null, mode: 'now' },
  );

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

  await startTestGuest(buildTestVmPaths(ctx.dataDir, created.id).vsockSocket, {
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

test('it refuses a use of a sleeping imp in wait mode, and leaves it asleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const opening = ctx.imps.openGuest({ kind: 'resolved', imp }, { countAs: 'ssh', mode: 'wait' });

  await expect(opening).rejects.toMatchObject({ code: 'INVALID_STATE' });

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

  const refusal = await ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  const guest = await opening;

  onTestFinished(guest.end);

  expect(reserved).toBe(1);
  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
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

  const sleeping = ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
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

  const refusal = await sleeping;
  const guest = await opening;

  onTestFinished(guest.end);

  expect(refusal).toBeNull();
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

  const refusal = await ctx.imps.trySleep({
    id: imp.id,
    why: 'idle',
    lastUseMs: imp.lastActiveAt.getTime(),
  });

  expect(opened?.lastRequestAt).toStrictEqual(new Date(ended.getTime() - 1000));
  expect(fresh?.lastRequestAt).toStrictEqual(ended);
  expect(fresh?.lastActiveAt).toStrictEqual(ended);
  expect(refusal).toStrictEqual(buildRefused('BUSY', 'It was in use when it was due to sleep.'));
});

test('#openGuest releases the count after a revoked credential fails its check', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'paint' });

  const imp = await readImpByName(ctx.db, 'paint');

  invariant(imp);

  const caller = buildTargetCaller(
    buildMockPrincipal({ credentialId: 'removed', revokedBy: ['removed'] }),
  );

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

  const found = await ctx.imps.withImp(target, () =>
    ctx.imps.openGuest(target, { countAs: null, mode: 'now' }),
  );

  expect(found.imp.id).toBe(imp.id);
  expect(found.available).toBeFalse();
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
