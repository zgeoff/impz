import { expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { ExitSchema, FRAME_TYPES, StartedSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { runBundleInstall } from '../../network/broker/guest/guest-trust';
import { listColdBoots, writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { JAIL_UIDS, readImpByName } from '../../platform/db/list-imps';
import { readImpDiskStatus } from '../../platform/db/read-imp-disk-status';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import { buildMockAgentSession } from '../../test-utils/imps/build-mock-agent-session';
import { seedColdBootAt } from '../../test-utils/platform/seed-cold-boot-at';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { seedImpMemory } from '../../test-utils/platform/seed-imp-memory';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubExecReplies } from '../../test-utils/vm/build-stub-exec-replies';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { seedSleepMeta } from '../../test-utils/vm/seed-sleep-meta';
import { buildVmPaths } from '../../vm/storage/vm-paths';

async function setupTest(
  config: Pick<
    MoveHostsOptions,
    'hook' | 'isShared' | 'readTapMac' | 'readNetnsTapMac' | 'source' | 'target'
  > = {},
) {
  // a target restores a guest from received memory only in a jail and a namespace
  const ctx = await setupMoveHosts({
    ...config,
    target: {
      cgroups: buildStubCpuCgroups().cgroups,
      ...config.target,
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true', ...config.target?.env },
    },
  });

  return {
    ...ctx,

    // an imp on the source with a small disk, whose data the move's set carries whole
    createImp: async (name: string) => {
      const image = await ctx.source.images.resolveImage('ubuntu');

      return ctx.source.imps.createImp({ name, image, diskMib: 1 });
    },
  };
}

test('it moves a sleeping imp with its memory into its own slot', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.createImp('first');

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');
  const left = await readImpByName(ctx.source.db, 'dev');

  expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ id: created.id, slot: 1, state: 'sleeping', moveState: null });

  const sleptMeta = await readSleepMeta(ctx.target.db, created.id);

  expect(sleptMeta).toBeObject();
  expect(left).toBeUndefined();
});

test('it wakes a warm-moved imp from its memory on the target', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.target.fake.wakes).toHaveLength(1);
});

test("it keeps each session's observed time through a warm move", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const paths = ctx.source.storage.resolveImpPaths(created.id);

  const meta = await readSleepMeta(ctx.source.db, paths.impId);

  invariant(meta);

  const sessions = [
    { ...buildMockAgentSession(), observedUnixMs: 1_760_000_090_000 },
    { ...buildMockAgentSession(), observedUnixMs: 1_760_000_095_000 },
  ];

  await seedSleepMeta(ctx.source.db, paths.impId, { ...meta, sessions });

  await ctx.runMove('dev');

  const moved = await readSleepMeta(ctx.target.db, created.id);

  expect(moved?.sessions).toStrictEqual(sessions);
});

test('it moves an elastic imp warm with its max memory', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
  expect(moved).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});

test('it lets the first wake on the target hold the memory an elastic imp had plugged', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const sourcePaths = ctx.source.storage.resolveImpPaths(created.id);

  const slept = await readSleepMeta(ctx.source.db, sourcePaths.impId);

  invariant(slept);

  await seedSleepMeta(ctx.source.db, sourcePaths.impId, {
    ...slept,
    memoryMib: 256,
    pluggedMib: 512,
  });

  await ctx.runMove('dev');
  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const lastLimit = ctx.target.memoryLimits.findLast((limit) => limit.impId === created.id);

  expect(lastLimit).toStrictEqual({ impId: created.id, guestMib: 768 });
});

test("it gives a jailed imp moved warm the target's own jail uid", async () => {
  const ctx = await setupTest({
    isShared: true,

    // The jailer needs a cgroup per VM.
    source: {
      cgroups: buildStubCpuCgroups({ isMemoryEnforced: true }).cgroups,
      env: { IMP_JAILER: 'true' },
    },
    target: {
      cgroups: buildStubCpuCgroups({ isMemoryEnforced: true }).cgroups,
      env: { IMP_JAILER: 'true' },
    },
  });

  await createUbuntuImage(ctx.source);

  await ctx.createImp('first');
  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const before = await readImpByName(ctx.source.db, 'dev');

  await ctx.runMove('dev');

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(before?.jailUid).toBe(JAIL_UIDS.first + 1);
  expect(moved?.jailUid).toBe(JAIL_UIDS.first);
});

test('it wakes a jailed imp moved warm as its jail uid, with its files in place', async () => {
  const ctx = await setupTest({
    isShared: true,

    source: {
      cgroups: buildStubCpuCgroups({ isMemoryEnforced: true }).cgroups,
      env: { IMP_JAILER: 'true' },
    },
    target: {
      cgroups: buildStubCpuCgroups({ isMemoryEnforced: true }).cgroups,
      env: { IMP_JAILER: 'true' },
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const paths = ctx.target.storage.resolveImpPaths(created.id);

  const memory = await readSleepFiles(ctx.target, created.id);

  invariant(memory);

  expect(ctx.target.fake.wakeJails).toStrictEqual([
    {
      jail: { uid: JAIL_UIDS.first, gid: JAIL_UIDS.first },
      files: [paths.disk, memory.vmstate, memory.memFile],
    },
  ]);
});

test("it installs the target's broker CA once at the first wake after a warm move", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  const before = await ctx.target.db
    .selectFrom('imps')
    .select('trust_pending')
    .where('id', '=', created.id)
    .executeTakeFirstOrThrow();

  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const after = await ctx.target.db
    .selectFrom('imps')
    .select('trust_pending')
    .where('id', '=', created.id)
    .executeTakeFirstOrThrow();

  expect(before.trust_pending).toBe(1);
  expect(after.trust_pending).toBe(0);
});

test('it keeps the broker CA install pending when the guest fails the push in the first wake after a warm move', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: {
      installBundle: (vsockPath, input) => runBundleInstall(dialStubAgent(vsockPath), input),
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.target.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });
  await ctx.target.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  await startStubAgent(
    buildVmPaths(ctx.target.storage.resolveImpPaths(created.id).directory).vsockSocket,
    buildStubExecReplies({
      started: [encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 })],
      exited: [encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 2, signal: 0 })],
    }),
  );

  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(moved?.isTrustPending).toBeTrue();
});

test('it pushes the broker CA in the next wake after the guest failed the push in the first wake after a warm move', async () => {
  const ctx = await setupTest({
    isShared: true,
    target: {
      installBundle: (vsockPath, input) => runBundleInstall(dialStubAgent(vsockPath), input),
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  const vsockPath = buildVmPaths(
    ctx.target.storage.resolveImpPaths(created.id).directory,
  ).vsockSocket;

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.target.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_EXAMPLE' });
  await ctx.target.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const failing = await startStubAgent(
    vsockPath,
    buildStubExecReplies({
      started: [encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 })],
      exited: [encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 2, signal: 0 })],
    }),
  );

  await ctx.targetApp.client.imps.wake({ name: 'dev' });
  await ctx.targetApp.client.imps.sleep({ name: 'dev' });

  failing.close();

  const succeeding = await startStubAgent(
    vsockPath,
    buildStubExecReplies({
      started: [encodeMessageFrame(FRAME_TYPES.started, StartedSchema, { pid: 9 })],
      exited: [encodeMessageFrame(FRAME_TYPES.exit, ExitSchema, { code: 0, signal: 0 })],
    }),
  );

  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(succeeding.received).not.toBeEmpty();
  expect(moved?.isTrustPending).toBeFalse();
});

test('it carries a pending disk grow with a warm move', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const slept = await readImpDiskStatus(ctx.source.db, created.id);

  invariant(slept);

  await seedImpFact(ctx.source.db, created.id, {
    kind: 'disk-written',
    disk: { bytes: slept.diskBytes, pending: true, expected: slept },
  });

  await ctx.runMove('dev');

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(moved?.isDiskGrowPending).toBe(true);
});

test("it removes the target's tap for the slot a warm move lands in", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  expect(ctx.target.removedTaps).toContain(`imp${String(created.slot)}`);
});

test('it carries the cold boots with a warm move', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const before = await listColdBoots(ctx.source.db, created.id);

  await ctx.runMove('dev');

  const carried = await listColdBoots(ctx.target.db, created.id);

  expect(before.map((boot) => boot.cause)).toStrictEqual(['start']);
  expect(carried).toStrictEqual(before);
});

test("it adds no cold boot when the target records the carried boot as a memory wake's report of it", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const before = await listColdBoots(ctx.source.db, created.id);

  const [slept] = before;

  invariant(slept);

  await ctx.runMove('dev');

  await writeUnknownBoot(ctx.target.db, created.id, slept.bootId, new Date());

  const after = await listColdBoots(ctx.target.db, created.id);

  expect(after).toStrictEqual(before);
});

test('it boots a warm-moved imp cold with the cause wake_fallback when its memory cannot load', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.createImp('first');

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  const targetMemory = await readSleepFiles(ctx.target, created.id);

  invariant(targetMemory);
  rmSync(targetMemory.memFile);

  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const boots = await listColdBoots(ctx.target.db, created.id);

  expect(boots.map((boot) => boot.cause)).toStrictEqual(['wake_fallback', 'start']);
});

test('it clamps a carried boot whose time is ahead of the target to its now', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.createImp('dev');

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const [boot] = await listColdBoots(ctx.source.db, created.id);

  invariant(boot);

  await seedColdBootAt(ctx.source, boot.bootId, ctx.target.now() + 60 * 60 * 1000);

  await ctx.runMove('dev');

  const [carried] = await listColdBoots(ctx.target.db, created.id);

  invariant(carried);

  expect(carried.bootId).toBe(boot.bootId);
  expect(Date.parse(carried.at)).toBeLessThanOrEqual(ctx.target.now());
});

test('it reads the namespace tap, not the host tap, of a namespace imp', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
    target: { env: { IMP_GUEST_NETNS: 'true' } },
    readTapMac: () => null,
  });

  await createUbuntuImage(ctx.source);

  await ctx.createImp('dev');
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status).toStrictEqual({ ticketId: expect.any(String), phase: 'committed' });
});
