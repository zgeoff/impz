import { expect, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import type { Fallback } from '../imps-contract/types';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { buildSleepTag } from '../sleep/build-sleep-tag';
import { toMemoryIdentity } from '../sleep/to-memory-identity';
import { readTaggedArtifact } from '../storage/artifacts/read-tagged-artifact';
import { LeaseLostError } from './lease-lost-error';
import type { WakeRequest } from './types';
import { CLAIM_WAKE_KIND, WAKE_KIND } from './wake-params';

interface TestOptions {
  readonly agentVersion?: string;
  readonly wrapDatabase?: (db: ImpDatabase) => ImpDatabase;
}

// A sleeping imp with namespaces on, whose memory a claim wake restores
async function setupTest(stack: AsyncDisposableStack, options: Readonly<TestOptions> = {}) {
  const harness = await startTestImpd(stack, {
    env: { ...readImpEnv(), IMP_GUEST_NETNS: 'true' },
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
  });

  harness.fake.agent.version = options.agentVersion ?? '0.22.0';

  await harness.createTestImage('ubuntu');
  await harness.client.imps.create({ name: 'dev' });
  await harness.client.imps.sleep({ name: 'dev' });

  const claim = {
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: true,
  };

  const freshBoots: Fallback[] = [];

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
      admit: () => Promise.resolve({ kind: 'admitted' }),
      bootFresh: (fallback) => {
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
    readClaimWake,
    readLease,
    readImpState: async () => {
      const imp = await readImpByName(harness.db, 'dev');

      return imp?.state;
    },
  });
}

test('#wakeVm of a claim reidentifies the guest, opens the lease and commits the imp as running, in that order', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const request = await ctx.readClaimWake();

  const hold = ctx.fake.holdCall('reidentifyGuest', 'before');
  const waking = ctx.vms.wakeVm(request);

  await hold.reached;

  const lease = await ctx.readLease();

  const during = {
    found: ctx.imps.guestNetwork.findLease({ slot: request.slot }),
    lease: lease?.state,
    imp: await ctx.readImpState(),
  };

  hold.release();

  const outcome = await waking;
  const opened = await ctx.readLease();

  expect({
    during,
    outcome: outcome.kind,
    bootId: outcome.vm.bootId,
    found: ctx.imps.guestNetwork.findLease({ slot: request.slot })?.state,
    lease: opened?.state,
    imp: await ctx.readImpState(),
    requests: ctx.fake.reidentifies,
  }).toStrictEqual({
    during: { found: null, lease: 'claiming', imp: 'sleeping' },
    outcome: 'restored',
    bootId: '00000000-0000-4000-9000-000000000001',
    found: 'open',
    lease: 'open',
    imp: 'running',
    requests: [
      {
        claimId: 'claim-1',
        hostname: 'forked',
        machineId: 'ab'.repeat(16),
        isHostKeyReset: true,
      },
    ],
  });
});

test('#wakeVm of a claim fails as wrong-guest, keeps the lease claiming and leaves no VM when the agent answers with the old boot ID', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const request = await ctx.readClaimWake();

  ctx.fake.setReidentifyKeepsBootId(true);

  const [woken] = await Promise.allSettled([ctx.vms.wakeVm(request)]);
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

test('#wakeVm refuses a claim whose memory holds an agent of 0.21.0, and sends no reidentify', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { agentVersion: '0.21.0' });
  const request = await ctx.readClaimWake();
  const [woken] = await Promise.allSettled([ctx.vms.wakeVm(request)]);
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

test('#wakeVm of a claim fails as a lost lease, and boots nothing fresh, when the lease is released before the claim step', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const request = await ctx.readClaimWake({ onUnusableMemory: 'boot' });

  const hold = ctx.fake.holdCall('waitForGuest', 'after');

  const [woken] = await Promise.allSettled([
    (async () => {
      const waking = ctx.vms.wakeVm(request);

      await hold.reached;

      const lease = await ctx.readLease();

      invariant(lease);

      await ctx.imps.guestNetwork.releaseSlot(lease);

      hold.release();

      return waking;
    })(),
  ]);

  expect({ woken, sent: ctx.fake.reidentifies, freshBoots: ctx.freshBoots }).toStrictEqual({
    woken: { status: 'rejected', reason: expect.any(LeaseLostError) },
    sent: [],
    freshBoots: [],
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
  const request = await ctx.readClaimWake({ claim: row.claim ? ctx.claim : null }, row.state);
  const [woken] = await Promise.allSettled([ctx.vms.wakeVm(request)]);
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

test.each([
  { onUnusableMemory: 'boot', expected: 'booted' },
  { onUnusableMemory: 'fail', expected: 'rejected' },
] as const)(
  '#wakeVm with no claim over a claiming lease ends as $expected with onUnusableMemory $onUnusableMemory, and never loads the memory',
  async (row) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);
    const built = await ctx.readClaimWake();

    // the claiming lease that another wake left, which a wake of the open kind must not use
    const claiming = await built.setUpLease();

    const request: WakeRequest = {
      ...built,
      claim: null,
      onUnusableMemory: row.onUnusableMemory,
      setUpLease: () =>
        ctx.imps.guestNetwork.setupSlot({
          slot: claiming.slot,
          impId: claiming.impId,
          link: claiming.link,
          state: 'open',
        }),
    };

    const [woken] = await Promise.allSettled([ctx.vms.wakeVm(request)]);

    expect({
      status: woken.status === 'fulfilled' ? 'booted' : woken.status,
      fallbacks: ctx.freshBoots.map((fallback) => fallback.reason),
      loads: ctx.fake.loads,
    }).toStrictEqual({
      status: row.expected,
      fallbacks:
        row.onUnusableMemory === 'boot'
          ? [
              {
                code: 'load-failed',
                detail: 'the lease of slot 0 is claiming, and the claim asks for open',
                isOomKill: false,
              },
            ]
          : [],
      loads: [],
    });
  },
);

test.each([
  { state: 'claiming', drift: 'open' },
  { state: 'open', drift: 'claiming' },
] as const)(
  'it starts a $state lease with its own ruleset, into a namespace that held the $drift one',
  async (row) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest(stack);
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

test.each(['before-commit', 'after-commit'] as const)(
  'it reidentifies a guest at most once, opens the lease only for an answered claim and runs only on an open lease, wherever impd dies %s',
  async (moment) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    await using baselineStack = new AsyncDisposableStack();

    await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

    const setupWrites = baseline.countWrites();
    const problems: string[] = [];
    const endings: string[] = [];

    for (let stopAt = setupWrites + 1; ; stopAt += 1) {
      invariant(stopAt < setupWrites + 40, 'no round ran the claim wake to its end');

      await using stack = new AsyncDisposableStack();

      const killer = buildOperationKiller({ stopAt, moment });

      const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });
      const request = await ctx.readClaimWake();

      const waking = ctx.vms.wakeVm(request);

      const ended = await Promise.race([
        waking.then(() => 'woke'),
        killer.stopped.then(() => 'killed'),
      ]);

      if (ended === 'woke') {
        break;
      }

      await ctx.restartImpd();

      const lease = await ctx.readLease();
      const state = await ctx.readImpState();

      const runs = ctx.fake.identityRuns.length;

      const broken = await readBrokenInvariants(ctx, true);

      endings.push(`${state ?? 'missing'} on ${lease?.state ?? 'no lease'}`);

      if (runs > 1) {
        problems.push(`stop ${String(stopAt)}: the guest was reidentified ${String(runs)} times`);
      }

      if (lease?.state === 'open' && runs === 0) {
        problems.push(`stop ${String(stopAt)}: the lease is open and no answer was taken`);
      }

      if (state === 'running' && lease?.state !== 'open') {
        problems.push(
          `stop ${String(stopAt)}: the imp runs on a ${lease?.state ?? 'missing'} lease`,
        );
      }

      for (const line of broken) {
        problems.push(`stop ${String(stopAt)}: ${line}`);
      }
    }

    expect(problems).toStrictEqual([]);
    expect(endings.length).toBeGreaterThan(3);
  },
);
