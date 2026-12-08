import { expect, onTestFinished, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { GUEST_LINK } from '../../host-net/leases/guest-link';
import { readImpByName } from '../../platform/db/list-imps';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { FORK_KIND } from '../../vm/runtime/fork-params';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';

interface TestOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly agentVersion?: string;
}

// An impd that forks memory: a jail, a namespace and the setting on, with an agent that knows the
// new identity
async function setupTest(options: Readonly<TestOptions> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const cgroups = buildStubCpuCgroups();

  const ctx = await startTestImpd(stack, {
    cgroups: cgroups.cgroups,
    env: {
      IMP_JAILER: 'true',
      IMP_GUEST_NETNS: 'true',
      IMP_MEMORY_FORKS: 'true',
      ...options.env,
    },
  });

  ctx.fake.agent.version = options.agentVersion ?? '0.22.0';

  await ctx.createTestImage('ubuntu');

  return Object.assign(ctx, {
    cgroups,
    readForkOperations: () => readOperationsOfKind(ctx.db, FORK_KIND),
    readImpState: async (name: string) => {
      const imp = await readImpByName(ctx.db, name);

      return imp?.state;
    },
    readVmState: async (name: string) => {
      const imp = await readImpByName(ctx.db, name);

      invariant(imp?.vmId);

      const pid = ctx.fake.findPid(imp.vmId);

      invariant(pid !== null);

      return ctx.fake.readState(pid);
    },

    // a running imp that has slept and woken once, so its dirty pages are tracked
    createWokenDev: async () => {
      const created = await ctx.client.imps.create({ name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });
      await ctx.client.imps.wake({ name: 'dev' });

      return created;
    },
  });
}

test('it forks a running imp into a sleeping one that holds its memory', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });

  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const meta = await readSleepMeta(ctx.db, copy.id);

  expect({
    fork: forked.state,
    source: await ctx.readImpState('dev'),
    sourceVm: await ctx.readVmState('dev'),
    sourcePath: meta?.fork?.sourceDiskPath,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    fork: 'sleeping',
    source: 'running',
    sourceVm: 'Running',
    sourcePath: expect.stringMatching(/\/disk\.ext4$/u),
    broken: [],
  });
});

test.each([
  {
    refusal: 'a source that is asleep',
    code: 'INVALID_STATE',
    arrange: async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      await ctx.client.imps.sleep({ name: 'dev' });
    },
  },
  {
    refusal: 'a source whose lease is not on the shared link',
    code: 'PRECONDITION_FAILED',
    arrange: async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const imp = await readImpByName(ctx.db, 'dev');

      invariant(imp);

      const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

      invariant(lease);

      await ctx.imps.guestNetwork.releaseSlot(lease);

      await ctx.imps.guestNetwork.setupSlot({
        slot: imp.slot,
        impId: imp.id,
        link: { ...GUEST_LINK, ip: '10.0.0.6/30' },
        state: 'open',
      });
    },
  },
  {
    refusal: 'a source whose lease is not open',
    code: 'PRECONDITION_FAILED',
    arrange: async (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      const imp = await readImpByName(ctx.db, 'dev');

      invariant(imp);

      const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

      invariant(lease);

      await ctx.imps.guestNetwork.releaseSlot(lease);

      await ctx.imps.guestNetwork.setupSlot({
        slot: imp.slot,
        impId: imp.id,
        link: GUEST_LINK,
        state: 'claiming',
      });
    },
  },
  {
    refusal: 'a source whose agent cannot take a new identity',
    code: 'AGENT_OUTDATED',
    agentVersion: '0.21.0',
    arrange: () => Promise.resolve(),
  },
  {
    refusal: 'a disk with no room for the memory file',
    code: 'DISK_FULL',
    arrange: (ctx: Awaited<ReturnType<typeof setupTest>>) => {
      ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
      ctx.diskUsage.availableBytes = 4 * 1024 ** 3;
    },
  },
])('it refuses a memory fork of $refusal and changes nothing', async (row) => {
  const options = row.agentVersion === undefined ? {} : { agentVersion: row.agentVersion };

  const ctx = await setupTest(options);

  await ctx.client.imps.create({ name: 'dev', memoryMib: 6144 });
  await row.arrange(ctx);

  expect(ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true })).rejects.toMatchObject(
    { code: row.code },
  );

  expect({
    copy: await readImpByName(ctx.db, 'copy'),
    operations: await ctx.readForkOperations(),
    paused:
      ctx.fake.alive.size > 0 && (await ctx.readImpState('dev')) === 'running'
        ? await ctx.readVmState('dev')
        : null,
  }).toStrictEqual({
    copy: undefined,
    operations: [],
    paused: expect.not.stringMatching('Paused'),
  });
});

test('it refuses a memory fork while the setting is off, and a disk fork still works', async () => {
  const ctx = await setupTest({ env: { IMP_MEMORY_FORKS: 'false' } });

  await ctx.client.imps.create({ name: 'dev' });

  expect(ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true })).rejects.toMatchObject(
    { code: 'PRECONDITION_FAILED' },
  );

  const disk = await ctx.client.imps.fork({ source: 'dev', name: 'disk-copy' });

  expect(disk.name).toBe('disk-copy');
});

test('it refuses a memory fork of a checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.checkpoints.create({ name: 'dev', label: 'one' });

  expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'one', memory: true }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it takes a full snapshot of a woken source on its next sleep after a fork', async () => {
  const ctx = await setupTest();

  await ctx.createWokenDev();
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect(ctx.fake.snapshotTypes).toStrictEqual(['Full', 'Diff', 'Full']);
});

test('it takes a diff for the first fork of a woken source and a full snapshot for the second fork and the sleep', async () => {
  const ctx = await setupTest();

  await ctx.createWokenDev();

  const created = await readImpByName(ctx.db, 'dev');

  invariant(created);

  await ctx.client.imps.fork({ source: 'dev', name: 'first', memory: true });
  await ctx.client.imps.fork({ source: 'dev', name: 'second', memory: true });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect({
    snapshots: ctx.fake.snapshotTypes,
    marker: await Bun.file(`${buildImpPaths(ctx.dataDir, created.id).snapshotDir}/mem.base-lost`)
      .text()
      .then(
        (text) => text.length > 0,
        () => false,
      ),
  }).toStrictEqual({ snapshots: ['Full', 'Diff', 'Full', 'Full'], marker: true });
});

test('it forks a source that never slept with a full snapshot and leaves no marker', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  expect({
    snapshots: ctx.fake.snapshotTypes,
    marker: await Bun.file(
      `${buildImpPaths(ctx.dataDir, created.id).snapshotDir}/mem.base-lost`,
    ).exists(),
  }).toStrictEqual({ snapshots: ['Full'], marker: false });
});

test('it wakes a fork as a claim wake on a claiming lease, and patches its drive before the guest runs', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const meta = await readSleepMeta(ctx.db, copy.id);

  await ctx.client.imps.wake({ name: 'copy' });

  const woken = await readImpByName(ctx.db, 'copy');
  const lease = await ctx.imps.guestNetwork.readImpLease(copy.id);

  const paths = buildImpPaths(ctx.dataDir, copy.id);
  const machineId = meta?.fork?.machineId ?? 'missing';

  expect({
    state: woken?.state,
    isIdentityResetPending: woken?.isIdentityResetPending,
    lease: lease?.state,
    claims: ctx.fake.reidentifies.map((claim) => ({
      hostname: claim.hostname,
      machineId: claim.machineId,
      isHostKeyReset: claim.isHostKeyReset,
    })),
    resume: ctx.fake.resumes.at(-1)?.patchedDisk,
    vsock: ctx.fake.vsockOverrides.get(woken?.vmId ?? ''),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    state: 'running',
    isIdentityResetPending: false,
    lease: 'open',
    claims: [{ hostname: 'copy', machineId, isHostKeyReset: true }],
    resume: paths.disk,
    vsock: expect.stringContaining('vsock'),
    broken: [],
  });
});

test('it wakes a fork a second time as a plain wake with no claim', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.client.imps.wake({ name: 'copy' });
  await ctx.client.imps.sleep({ name: 'copy' });

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const meta = await readSleepMeta(ctx.db, copy.id);

  const claimsBefore = ctx.fake.reidentifies.length;
  const resumesBefore = ctx.fake.resumes.length;

  await ctx.client.imps.wake({ name: 'copy' });

  const lease = await ctx.imps.guestNetwork.readImpLease(copy.id);

  expect({
    fork: meta?.fork,
    claims: ctx.fake.reidentifies.length - claimsBefore,
    patched: ctx.fake.resumes.slice(resumesBefore).map((resume) => resume.patchedDisk),
    lease: lease?.state,
  }).toStrictEqual({ fork: undefined, claims: 0, patched: [null], lease: 'open' });
});

test('it boots a fork fresh on its first wake once jails are off, and never loads its memory', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const loadsBefore = ctx.fake.loads.length;

  await ctx.restartImpd(undefined, { env: { IMP_JAILER: 'false' } });

  const woken = await ctx.client.imps.wake({ name: 'copy' });

  expect({
    state: woken.state,
    loads: ctx.fake.loads.length - loadsBefore,
    boots: ctx.fake.boots.filter((boot) => boot.hostname === 'copy').length,
  }).toStrictEqual({ state: 'running', loads: 0, boots: 1 });
});

test('it wakes a fork made while the setting was on once the setting is off', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.restartImpd(undefined, { env: { IMP_MEMORY_FORKS: 'false' } });

  const woken = await ctx.client.imps.wake({ name: 'copy' });

  expect({ state: woken.state, claims: ctx.fake.reidentifies.length }).toStrictEqual({
    state: 'running',
    claims: 1,
  });
});
