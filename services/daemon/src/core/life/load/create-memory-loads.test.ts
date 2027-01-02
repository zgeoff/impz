import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../../test-utils/platform/build-operation-trace';
import { seedImpFact } from '../../../test-utils/platform/seed-imp-fact';
import { seedOperationParams } from '../../../test-utils/platform/seed-operation-params';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { buildFirecrackerHandle, buildVmId } from '../../drivers/vm/vm-handle';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import type { LoggedDatabase } from '../../events/open-imp-database';
import { readTaggedArtifact } from '../../files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { readImpByName } from '../../rows/list-imps';
import { listColdBoots } from '../../state/list-cold-boots';
import { toMemoryIdentity } from '../saved-memory/to-memory-identity';
import type { Fallback, WakeRequest } from './types';
import { CLAIM_WAKE_KIND, WAKE_KIND, WakeParamsSchema } from './wake-params';

interface TestOptions {
  readonly frozenClockMs?: number;
  readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;
  readonly boundaries?: TestImpdOptions['boundaries'];
}

// An impd with namespaces on, whose agent is 0.22.0 until a test says otherwise
async function setupTest(stack: AsyncDisposableStack, options: Readonly<TestOptions> = {}) {
  const harness = await startTestImpd(stack, {
    env: { ...readImpEnv(), IMP_GUEST_NETNS: 'true' },
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
    ...(options.frozenClockMs !== undefined && { frozenClockMs: options.frozenClockMs }),
    ...(options.boundaries !== undefined && { boundaries: options.boundaries }),
  });

  harness.fake.agent.version = '0.22.0';

  const claim = {
    kind: 'reidentify' as const,
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: true,
  };

  const freshBoots: Fallback[] = [];
  const failedVMs: (string | undefined)[] = [];

  // the wake request that restores the imp's memory, with the claim and a claiming lease. The
  // imp's open lease goes first, as the caller of a claim wake releases the lease that the guest's
  // memory held.
  const readClaimWake = async (
    overrides: Partial<WakeRequest> = {},
    leaseState: 'claiming' | 'open' = 'claiming',
  ): Promise<WakeRequest> => {
    const imp = await readImpByName(harness.db, 'dev');

    invariant(imp);

    const held = await harness.imps.guestNetwork.readImpLease(imp.id);
    const meta = await readSleepMeta(harness.db, imp.id);
    const tagged = await readTaggedArtifact(harness.db, buildSleepTag(imp.id));

    invariant(held && meta && tagged);

    await harness.imps.guestNetwork.releaseSlot(held);

    const vmstate = await harness.storage.openPart(tagged.storageKey, 'vmstate');
    const memFile = await harness.storage.openPart(tagged.storageKey, 'mem');

    return {
      vmId: buildVmId(),
      impId: imp.id,
      slot: imp.slot,
      cpu: imp.cpu,
      memoryMib: imp.memoryMib,
      jailUid: imp.jailUid,
      setUpLease: () =>
        harness.imps.guestNetwork.setupSlot({
          slot: imp.slot,
          impId: imp.id,
          link: held.link,
          state: leaseState,
        }),
      readOnlyFiles: meta.systemDrivePath === undefined ? [] : [meta.systemDrivePath],
      memory: toMemoryIdentity(meta),
      memoryFiles: { artifactId: tagged.id, vmstate, memFile },
      onUnusableMemory: 'fail',
      claim,
      expectedAgentVersion: meta.agentVersion,
      bootFresh: (fallback, vmID) => {
        failedVMs.push(vmID);
        freshBoots.push(fallback);

        return Promise.resolve({
          handle: buildFirecrackerHandle('v_fresh'),
          hugePages: 'None',
          firecrackerVersion: 'v1',
          agentVersion: '0.22.0',
          timings: {},
        });
      },
      ...overrides,
    };
  };

  const readLease = async () => {
    const imp = await readImpByName(harness.db, 'dev');

    invariant(imp);

    return harness.imps.guestNetwork.readImpLease(imp.id);
  };

  return Object.assign(harness, {
    claim,
    freshBoots,
    failedVMs,
    readClaimWake,
    readLease,

    // an imp that sleeps on the agent version the test set
    sleepDev: async () => {
      await harness.createTestImage('ubuntu');

      await createReadyImp(harness.client, { name: 'dev' });

      await harness.client.imps.sleep({ name: 'dev' });
    },
    readImpState: async () => {
      const imp = await readImpByName(harness.db, 'dev');

      return imp?.state;
    },

    // the boot IDs that impd recorded for the imp, the latest first
    readBootIds: async () => {
      const imp = await readImpByName(harness.db, 'dev');

      invariant(imp);

      const boots = await listColdBoots(harness.db, imp.id);

      return boots.map((boot) => boot.bootID);
    },

    // the reason of every fresh boot that a wake fell back to
    readFallbackReasons: async () => {
      const logID = await harness.db.log.readLogID();
      const page = await harness.client.events.list({ after: 0, logID, limit: 1000 });

      return page.events.flatMap((event) =>
        event.ev === 'ImpChanged' && event.reason === 'booted' && event.detail?.fallback
          ? [event.detail.fallback.reason]
          : [],
      );
    },
  });
}

test('#wakeVm of a claim reidentifies the guest, opens the lease and commits the imp as running with the new boot ID, in that order', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const trace = buildOperationTrace(ctx.db);

  const request = await ctx.readClaimWake();

  const hold = ctx.fake.holdCall('reidentifyGuest', 'before');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;

  const lease = await ctx.readLease();

  const during = {
    found: ctx.imps.guestNetwork.findLease({ slot: request.slot }),
    lease: lease?.state,
    imp: await ctx.readImpState(),
  };

  hold.release();

  const outcome = await waking;

  const completed = trace.read();

  const opened = await ctx.readLease();
  const bootIds = await ctx.readBootIds();

  expect({
    during,
    writes: completed.writes.length,
    rolledBack: completed.rolledBack,
    outcome: outcome.kind,
    bootId: outcome.vm.bootId,
    found: ctx.imps.guestNetwork.findLease({ slot: request.slot })?.state,
    lease: opened?.state,
    imp: await ctx.readImpState(),
    latestBootId: bootIds[0],
    requests: ctx.fake.reidentifies,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    during: { found: null, lease: 'claiming', imp: 'sleeping' },
    writes: 12,
    rolledBack: [],
    outcome: 'restored',
    bootId: '00000000-0000-4000-9000-000000000001',
    found: 'open',
    lease: 'open',
    imp: 'running',
    latestBootId: '00000000-0000-4000-9000-000000000001',
    requests: [
      {
        claimId: 'claim-1',
        hostname: 'forked',
        machineId: 'ab'.repeat(16),
        isHostKeyReset: true,
      },
    ],
    broken: [],
  });
});

test('#wakeVm of a claim fails as wrong-guest, keeps the lease claiming and leaves no VM when the agent answers with the old boot ID', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();

  ctx.fake.setReidentifyKeepsBootId(true);

  const [woken] = await Promise.allSettled([ctx.loads.wakeVM(request)]);
  const lease = await ctx.readLease();

  expect(woken).toMatchObject({
    status: 'rejected',
    reason: { name: 'UnusableMemoryError', fallback: { reason: { code: 'wrong-guest' } } },
  });

  expect({
    lease: lease?.state,
    vms: ctx.fake.alive.size,
    imp: await ctx.readImpState(),
  }).toStrictEqual({ lease: 'claiming', vms: 0, imp: 'sleeping' });
});

test('#wakeVm of a claim fails as wrong-guest, and boots nothing fresh, when an agent that passed the version check answers UNKNOWN_OP', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake({ onUnusableMemory: 'boot' });

  ctx.fake.setReidentifyRefused(true);

  const outcome = await ctx.loads.wakeVM(request);
  const lease = await ctx.readLease();

  expect({
    outcome: outcome.kind,
    reasons: ctx.freshBoots.map((fallback) => fallback.reason.code),
    lease: lease?.state,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({
    outcome: 'booted',
    reasons: ['wrong-guest'],
    lease: 'claiming',
    vms: 0,
  });
});

test('#wakeVm refuses a claim whose memory holds an agent of 0.21.0, and sends no reidentify', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  ctx.fake.agent.version = '0.21.0';

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();
  const [woken] = await Promise.allSettled([ctx.loads.wakeVM(request)]);
  const claimWakes = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);

  expect(woken).toMatchObject({
    status: 'rejected',
    reason: { name: 'UnusableMemoryError', fallback: { reason: { code: 'wrong-guest' } } },
  });

  expect({ sent: ctx.fake.reidentifies, loads: ctx.fake.loads, claimWakes }).toStrictEqual({
    sent: [],
    loads: [],
    claimWakes: [],
  });
});

test('#wakeVm of a claim drops the memory, and boots fresh, when the lease is released after the resume began', async () => {
  await using stack = new AsyncDisposableStack();

  const fallbackAtMs = Date.UTC(2026, 2, 4, 5, 6, 7);

  const ctx = await setupTest(stack, { frozenClockMs: fallbackAtMs });

  await ctx.sleepDev();

  const request = await ctx.readClaimWake({ onUnusableMemory: 'boot' });

  const hold = ctx.fake.holdCall('waitForGuest', 'after');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;

  const lease = await ctx.readLease();

  invariant(lease);

  await ctx.imps.guestNetwork.releaseSlot(lease);

  hold.release();

  const [woken] = await Promise.allSettled([waking]);

  expect({
    woken: woken.status,
    sent: ctx.fake.reidentifies,
    failedVMs: ctx.failedVMs,
    freshBoots: ctx.freshBoots,
  }).toStrictEqual({
    woken: 'fulfilled',
    sent: [],
    failedVMs: [ctx.fake.resumes.at(-1)?.vmId],
    freshBoots: [
      {
        atMs: fallbackAtMs,
        isMemoryKept: false,
        reason: {
          code: 'load-failed',
          detail: expect.stringContaining('is gone'),
          isOomKill: false,
        },
      },
    ],
  });
});

test('#wakeVm of a claim fails, and the imp stops with no memory, when the lease is released after the resume began and the wake may not boot fresh', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake({ onUnusableMemory: 'fail' });

  const hold = ctx.fake.holdCall('waitForGuest', 'after');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;

  const lease = await ctx.readLease();

  invariant(lease);

  await ctx.imps.guestNetwork.releaseSlot(lease);

  hold.release();

  const [woken] = await Promise.allSettled([waking]);

  expect({
    woken: woken.status,
    freshBoots: ctx.freshBoots,
    alive: ctx.fake.alive.size,
  }).toStrictEqual({ woken: 'rejected', freshBoots: [], alive: 0 });
});

test('#wakeVm of a claim drops the memory, and boots fresh, when the lease is released after the claim step read it', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake({ onUnusableMemory: 'boot' });

  const hold = ctx.fake.holdCall('reidentifyGuest', 'after');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;

  const lease = await ctx.readLease();

  invariant(lease);

  await ctx.imps.guestNetwork.releaseSlot(lease);

  hold.release();

  const [woken] = await Promise.allSettled([waking]);

  expect({
    woken: woken.status,
    freshBoots: ctx.freshBoots.map((boot) => boot.reason.code),
    imp: await ctx.readImpState(),
  }).toStrictEqual({ woken: 'fulfilled', freshBoots: ['load-failed'], imp: 'sleeping' });
});

test('#wakeVm of a claim shuts the lease again, and leaves the imp asleep, when the commit of the imp fails after the lease opened', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();
  const lease = await request.setUpLease();

  invariant(lease.attachment.kind === 'netns');

  const hold = ctx.fake.holdCall('reidentifyGuest', 'after');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;

  // the imp leaves the state that the wake expects, so the commit of its row fails
  await seedImpFact(ctx.db, request.impId, { kind: 'stopped' });

  hold.release();

  const [woken] = await Promise.allSettled([waking]);
  const after = await ctx.readLease();

  expect({
    woken: woken.status,
    lease: after?.state,
    found: ctx.imps.guestNetwork.findLease({ slot: request.slot }),
    ruleset: ctx.netnsRulesets.get(lease.attachment.netns),
    vms: ctx.fake.alive.size,
  }).toStrictEqual({
    woken: 'rejected',
    lease: 'claiming',
    found: null,
    ruleset: 'claiming',
    vms: 0,
  });
});

test('#wakeVm of a claim stops the VM when the commit of the imp fails after the lease opened and shutting the lease fails too', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();

  await request.setUpLease();

  const hold = ctx.fake.holdCall('reidentifyGuest', 'after');
  const waking = ctx.loads.wakeVM(request);

  await hold.reached;
  await seedImpFact(ctx.db, request.impId, { kind: 'stopped' });

  ctx.db.sqlite.run(
    `CREATE TRIGGER refuse_close BEFORE UPDATE ON slot_leases
     WHEN NEW.state = 'claiming' BEGIN SELECT RAISE(ABORT, 'the row write failed'); END`,
  );

  hold.release();

  const [woken] = await Promise.allSettled([waking]);

  expect({
    woken: woken.status,
    survived: woken.status === 'rejected' && woken.reason instanceof VmSurvivedError,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({
    woken: 'rejected',
    survived: false,
    vms: 0,
  });
});

test('#wakeVm of a claim fails, leaves no VM, and keeps the lease claiming and closed, when the write of the open lease row fails', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();
  const lease = await request.setUpLease();

  invariant(lease.attachment.kind === 'netns');

  ctx.db.sqlite.run(
    `CREATE TRIGGER refuse_open BEFORE UPDATE ON slot_leases
     WHEN NEW.state = 'open' BEGIN SELECT RAISE(ABORT, 'the row write failed'); END`,
  );

  const [woken] = await Promise.allSettled([ctx.loads.wakeVM(request)]);
  const after = await ctx.readLease();

  expect({
    woken: woken.status,
    vms: ctx.fake.alive.size,
    imp: await ctx.readImpState(),
    lease: after?.state,
    ruleset: ctx.netnsRulesets.get(lease.attachment.netns),
  }).toStrictEqual({
    woken: 'rejected',
    vms: 0,
    imp: 'sleeping',
    lease: 'claiming',
    ruleset: 'claiming',
  });
});

test.each([
  {
    name: 'a claim with an open lease',
    state: 'open',
    claim: true,
    message: 'needs a claiming lease',
  },
  {
    name: 'no claim with a claiming lease',
    state: 'claiming',
    claim: false,
    message: 'cannot attach to the claiming lease',
  },
] as const)('#wakeVm refuses $name before any operation starts', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const request = await ctx.readClaimWake({ claim: row.claim ? ctx.claim : null }, row.state);
  const [woken] = await Promise.allSettled([ctx.loads.wakeVM(request)]);
  const wakes = await readOperationsOfKind(ctx.db, WAKE_KIND);
  const claimWakes = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);

  expect({ woken, wakes, claimWakes }).toStrictEqual({
    woken: {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining(row.message) }),
    },
    wakes: [],
    claimWakes: [],
  });
});

test('it boots a fresh guest on an open lease that replaces the claiming lease a wake with no claim found, and never loads the memory', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const held = await ctx.imps.guestNetwork.readImpLease(imp.id);

  invariant(held);

  await ctx.imps.guestNetwork.releaseSlot(held);

  const claiming = await ctx.imps.guestNetwork.setupSlot({
    slot: imp.slot,
    impId: imp.id,
    link: held.link,
    state: 'claiming',
  });

  await ctx.client.imps.wake({ name: 'dev' });

  const lease = await ctx.readLease();

  expect({
    imp: await ctx.readImpState(),
    lease: lease?.state,
    isReplaced: lease?.leaseId !== claiming.leaseId,
    reasons: await ctx.readFallbackReasons(),
    loads: ctx.fake.loads,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    imp: 'running',
    lease: 'open',
    isReplaced: true,
    reasons: [
      {
        code: 'load-failed',
        detail: `the lease of slot ${String(imp.slot)} is claiming, and the claim asks for open`,
        isOomKill: false,
      },
    ],
    loads: [],
    broken: [],
  });
});

test('#wakeVm with no claim over a claiming lease fails, and never loads the memory, when it may not boot fresh', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.sleepDev();

  const built = await ctx.readClaimWake();

  // the claiming lease that another wake left, which a wake of the open kind must not use
  const claiming = await built.setUpLease();

  const request: WakeRequest = {
    ...built,
    claim: null,
    onUnusableMemory: 'fail',
    setUpLease: () =>
      ctx.imps.guestNetwork.setupSlot({
        slot: claiming.slot,
        impId: claiming.impId,
        link: claiming.link,
        state: 'open',
      }),
  };

  const [woken] = await Promise.allSettled([ctx.loads.wakeVM(request)]);

  expect({
    woken,
    freshBoots: ctx.freshBoots,
    loads: ctx.fake.loads,
  }).toMatchObject({
    woken: {
      status: 'rejected',
      reason: {
        name: 'UnusableMemoryError',
        fallback: { reason: { code: 'load-failed' } },
      },
    },
    freshBoots: [],
    loads: [],
  });
});

test.each([
  { state: 'claiming', drift: 'open' },
  { state: 'open', drift: 'claiming' },
] as const)(
  'it starts a $state lease with its own ruleset, into a namespace that held the $drift one',
  async (row) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);

    await ctx.sleepDev();

    const built = await ctx.readClaimWake();
    const claiming = await built.setUpLease();

    const lease =
      row.state === 'claiming'
        ? claiming
        : await (async () => {
            await ctx.imps.guestNetwork.releaseSlot(claiming);

            return ctx.imps.guestNetwork.setupSlot({
              slot: claiming.slot,
              impId: claiming.impId,
              link: claiming.link,
              state: 'open',
            });
          })();

    invariant(lease.attachment.kind === 'netns');

    ctx.netnsRulesets.set(lease.attachment.netns, row.drift);

    await ctx.restartImpd();

    expect(ctx.netnsRulesets.get(lease.attachment.netns)).toBe(row.state);
  },
);

test('it finishes a claim wake that a restart cut, with the claim that its stored params hold, and an open lease, once impd starts', async () => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({
    stopAt: 'unarmed',
    moment: 'after-commit',
  });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.sleepDev();

  const trace = buildOperationTrace(ctx.db);
  const resumesBefore = ctx.fake.resumes.length;

  killer.arm(1);

  const request = await ctx.readClaimWake();
  const released = await ctx.readLease();

  invariant(released === null, 'The original lease must be gone before the wake claims it.');

  ignoreRejection(
    ctx.loads.wakeVM(request),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  expect(trace.read()).toStrictEqual({ writes: ['vm.claim-wake queued'], rolledBack: [] });

  expect({
    loads: ctx.fake.loads.length,
    resumes: ctx.fake.resumes.length - resumesBefore,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({ loads: 0, resumes: 0, vms: 0 });

  const [cut] = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);

  invariant(cut);

  const lease = await ctx.readLease();

  invariant(lease?.attachment.kind === 'netns');

  const params = WakeParamsSchema.parse(cut.params);

  expect(params.claim).toStrictEqual(ctx.claim);
  expect(lease.state).toBe('claiming');

  // a table that an opening left behind a claiming row
  ctx.netnsRulesets.set(lease.attachment.netns, 'open');

  await seedOperationParams(ctx.db, cut.id, {
    ...params,
    claim: { ...ctx.claim, claimId: 'claim-stored' },
  });

  // the replay stops at its claim, so what the start left shows before the claim opens the lease
  const hold = ctx.fake.holdCall('reidentifyGuest', 'before');
  const restarting = ctx.restartImpd();

  await hold.reached;

  const rulesetAtReplay = ctx.netnsRulesets.get(lease.attachment.netns);

  hold.release();

  await restarting;

  const [recovered] = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);
  const opened = await ctx.readLease();

  expect({
    rulesetAtReplay,
    operation: recovered?.state,
    lease: opened?.state,
    ruleset: ctx.netnsRulesets.get(lease.attachment.netns),
    imp: await ctx.readImpState(),
    claims: ctx.fake.reidentifies.map((sent) => sent.claimId),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    rulesetAtReplay: 'claiming',
    operation: 'succeeded',
    lease: 'open',
    ruleset: 'open',
    imp: 'running',
    claims: ['claim-stored'],
    broken: [],
  });
});

test('it asks the parts again before it opens the network of a claim wake that a restart cut after the guest resumed', async () => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({ stopAt: 'unarmed', moment: 'after-commit' });
  const asked: string[] = [];

  const ctx = await setupTest(stack, {
    wrapDatabase: killer.wrap,
    boundaries: {
      startParts: [
        {
          name: 'traffic',
          hooks: {
            beforeStart: (imp) => {
              asked.push(imp.name);

              return Promise.resolve(null);
            },
          },
        },
      ],
    },
  });

  await ctx.sleepDev();

  const trace = buildOperationTrace(ctx.db);
  const resumesBefore = ctx.fake.resumes.length;
  const askedBefore = asked.length;

  killer.arm(7);

  const request = await ctx.readClaimWake();
  const released = await ctx.readLease();

  invariant(released === null, 'The original lease must be gone before the wake claims it.');

  ignoreRejection(
    ctx.loads.wakeVM(request),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  expect(trace.read()).toStrictEqual({
    writes: [
      'vm.claim-wake queued',
      'vm.claim-wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
    ],
    rolledBack: [],
  });

  expect({
    loads: ctx.fake.loads.length,
    resumes: ctx.fake.resumes.length - resumesBefore,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({ loads: 1, resumes: 1, vms: 1 });

  expect(asked.slice(askedBefore)).toStrictEqual(['dev']);

  asked.splice(0);

  const shut = await ctx.readLease();

  const hold = ctx.fake.holdCall('reidentifyGuest', 'before');
  const restarting = ctx.restartImpd();

  await hold.reached;

  const askedAtClaim = [...asked];

  const [atClaim] = await Promise.all([ctx.readLease().finally(hold.release), restarting]);
  const opened = await ctx.readLease();

  expect({
    askedAtClaim,
    asked,
    leases: [shut?.state, atClaim?.state, opened?.state],
    imp: await ctx.readImpState(),
  }).toStrictEqual({
    askedAtClaim: ['dev'],
    asked: ['dev'],
    leases: ['claiming', 'claiming', 'open'],
    imp: 'running',
  });
});

// The wake's operation writes are numbered from the first after the imp sleeps: 12 in all. Each
// write is cut once before its commit and once after it.
test.each([
  ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((stop) => ({
    moment: 'before-commit' as const,
    stop,
    rolledBack: [stop],
  })),
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((stop) => ({
    moment: 'after-commit' as const,
    stop,
    rolledBack: [],
  })),
])(
  'it leaves a claim wake that impd dies in at write $stop $moment finished: the imp runs on an open lease with the one boot ID that the host took',
  async (row) => {
    await using stack = new AsyncDisposableStack();

    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

    await ctx.sleepDev();

    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    const request = await ctx.readClaimWake();

    ignoreRejection(
      ctx.loads.wakeVM(request),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'vm.claim-wake queued',
      'vm.claim-wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest undo',
      'waitForGuest succeeded, claimGuest running',
      'claimGuest undo',
      'claimGuest succeeded',
      'vm.claim-wake succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.rolledBack,
    });

    // what the dead impd left: a lease row or a ruleset that is open is one for a claim that the
    // agent answered
    const leaseAtCut = await ctx.readLease();

    invariant(leaseAtCut?.attachment.kind === 'netns');

    const rulesetAtCut = ctx.netnsRulesets.get(leaseAtCut.attachment.netns);
    const identityRunsAtCut = [...ctx.fake.identityRuns];

    await ctx.restartImpd();

    const [claimWake] = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);
    const lease = await ctx.readLease();

    expect([
      [leaseAtCut.state, identityRunsAtCut],
      [rulesetAtCut, identityRunsAtCut],
    ]).not.toContainEqual(['open', []]);

    expect({
      operation: claimWake?.state,
      imp: await ctx.readImpState(),
      lease: lease?.state,
      bootIds: await ctx.readBootIds(),
      identityRuns: ctx.fake.identityRuns,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      operation: 'succeeded',
      imp: 'running',
      lease: 'open',
      bootIds: ['00000000-0000-4000-9000-000000000001', expect.any(String)],
      identityRuns: ['claim-1'],
      broken: [],
    });
  },
);

test('#wakeVm of a claim ends the imp stopped with no memory, and the next boot says why, when the lease is lost after the resume committed and impd restarts', async () => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({ stopAt: 'unarmed', moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.sleepDev();

  const trace = buildOperationTrace(ctx.db);
  const resumesBefore = ctx.fake.resumes.length;

  killer.arm(7);

  const request = await ctx.readClaimWake();
  const released = await ctx.readLease();

  invariant(released === null, 'The original lease must be gone before the wake claims it.');

  ignoreRejection(
    ctx.loads.wakeVM(request),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  expect(trace.read()).toStrictEqual({
    writes: [
      'vm.claim-wake queued',
      'vm.claim-wake running, launch running',
      'launch undo',
      'launch succeeded, loadMemory running',
      'loadMemory undo',
      'loadMemory succeeded, resume running',
      'resume succeeded, waitForGuest running',
    ],
    rolledBack: [],
  });

  expect({
    loads: ctx.fake.loads.length,
    resumes: ctx.fake.resumes.length - resumesBefore,
    vms: ctx.fake.alive.size,
  }).toStrictEqual({ loads: 1, resumes: 1, vms: 1 });

  const lease = await ctx.readLease();

  invariant(lease);

  expect(lease.state).toBe('claiming');

  await ctx.imps.guestNetwork.releaseSlot(lease);

  const lost = await ctx.readLease();

  expect(lost).toBeNull();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const stoppedState = {
    imp: imp.state,
    memory: await readSleepMeta(ctx.db, imp.id),
    alive: ctx.fake.alive.size,
  };

  await ctx.client.imps.wake({ name: 'dev' });

  const boots = await listColdBoots(ctx.db, imp.id);

  expect({
    stopped: stoppedState,
    causes: boots.map((boot) => boot.cause),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    stopped: { imp: 'stopped', memory: null, alive: 0 },
    causes: ['wake_fallback', expect.any(String)],
    broken: [],
  });
});

test('#readBrokenInvariants accepts the open lease of a claim wake that impd dies in after its claim step committed and before the wake ended', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  await using baselineStack = new AsyncDisposableStack();

  const baselineCtx = await setupTest(baselineStack, {
    wrapDatabase: baseline.wrap,
  });

  await baselineCtx.sleepDev();

  const baselineRequest = await baselineCtx.readClaimWake();

  await baselineCtx.loads.wakeVM(baselineRequest);

  const wakeWrites = baseline.countWrites();

  await using stack = new AsyncDisposableStack();

  // the claim wake's last write ends the operation, after the claim step's commit
  const killer = buildOperationKiller({ stopAt: wakeWrites, moment: 'before-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.sleepDev();

  const request = await ctx.readClaimWake();

  const trace = buildOperationTrace(ctx.db);

  ignoreRejection(
    ctx.loads.wakeVM(request),
    'the killer hangs this call at its cut, and the test reads what is left',
  );

  await killer.stopped;

  const cut = trace.read();

  expect(cut.writes.at(-1)).toBe('vm.claim-wake succeeded');
  expect(cut.rolledBack).toStrictEqual([cut.writes.length]);

  const [claimWake] = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);
  const lease = await ctx.readLease();

  expect({
    operation: claimWake?.state,
    claimStep: claimWake?.steps.find((step) => step.name === 'claimGuest')?.state,
    lease: lease?.state,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    operation: 'running',
    claimStep: 'succeeded',
    lease: 'open',
    broken: [],
  });
});

test('it leaves a claim wake that impd dies in before it wrote its operation not started: the imp sleeps and the lease stays claiming', async () => {
  await using stack = new AsyncDisposableStack();

  const killer = buildOperationKiller({ stopAt: 'unarmed', moment: 'before-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await ctx.sleepDev();

  const trace = buildOperationTrace(ctx.db);

  killer.arm(1);

  const request = await ctx.readClaimWake();

  ignoreRejection(
    ctx.loads.wakeVM(request),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  expect(trace.read()).toStrictEqual({ writes: ['vm.claim-wake queued'], rolledBack: [1] });

  // what the dead impd left, before the restart can close anything: no claim ran, so neither the
  // lease row nor the loaded ruleset is open
  const leaseAtCut = await ctx.readLease();

  invariant(leaseAtCut?.attachment.kind === 'netns');

  const rulesetAtCut = ctx.netnsRulesets.get(leaseAtCut.attachment.netns);

  await ctx.restartImpd();

  const claimWakes = await readOperationsOfKind(ctx.db, CLAIM_WAKE_KIND);
  const lease = await ctx.readLease();

  expect({
    atCut: [leaseAtCut.state, rulesetAtCut],
    claimWakes,
    imp: await ctx.readImpState(),
    lease: lease?.state,
    sent: ctx.fake.reidentifies,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    atCut: ['claiming', 'claiming'],
    claimWakes: [],
    imp: 'sleeping',
    lease: 'claiming',
    sent: [],
    broken: [],
  });
});
