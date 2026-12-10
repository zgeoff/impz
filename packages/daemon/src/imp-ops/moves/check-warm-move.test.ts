import { expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { create } from '@bufbuild/protobuf';
import {
  ExitSchema,
  FRAME_TYPES,
  ServicesListSchema,
  StartedSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { MoveOfferReplySchema } from '@impz/api';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { runBundleInstall } from '../../network/broker/guest/guest-trust';
import { listColdBoots, writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { JAIL_UIDS, readImpByName, updateImpDisk } from '../../platform/db/list-imps';
import { writeMember, writeNetwork } from '../../platform/db/list-networks';
import { probeSlotFree } from '../../platform/db/probe-slot-free';
import { readGuestLink } from '../../platform/db/read-guest-link';
import { createUbuntuImage, setupMoveHosts } from '../../test-utils/imp-ops/create-move-hosts';
import type { MoveHostsOptions } from '../../test-utils/imp-ops/create-move-hosts';
import {
  buildJsonMoveFrame,
  makeStubMoveStreamRewrite,
} from '../../test-utils/imp-ops/make-stub-move-stream-rewrite';
import { buildMockAgentSession } from '../../test-utils/imps/build-mock-agent-session';
import { seedColdBootAt } from '../../test-utils/platform/seed-cold-boot-at';
import { seedImpMemory } from '../../test-utils/platform/seed-imp-memory';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubExecReplies } from '../../test-utils/vm/build-stub-exec-replies';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { seedLegacySleepFolder } from '../../test-utils/vm/seed-legacy-sleep-folder';
import { seedSleepMeta } from '../../test-utils/vm/seed-sleep-meta';
import { VmIdentitySchema } from '../../vm/sleep/vm-identity';
import { buildVmPaths } from '../../vm/storage/vm-paths';
import { MOVE_FRAMES, readJsonPayload } from './move-frames';
import { MOVE_PART_HEADER, MoveHeaderSchema } from './move-header';

function setupTest(
  config: Pick<
    MoveHostsOptions,
    'hook' | 'isShared' | 'partBytes' | 'readTapMac' | 'readNetnsTapMac' | 'source' | 'target'
  > = {},
) {
  return setupMoveHosts(config);
}

test('it moves a sleeping imp with its memory into its own slot', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'first', image: 'ubuntu' });

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');
  const left = await readImpByName(ctx.source.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved).toMatchObject({ id: created.id, slot: 1, state: 'sleeping', moveState: null });

  const sleptMeta = await readSleepMeta(ctx.target.db, created.id);

  expect(sleptMeta).toBeObject();
  expect(left).toBeUndefined();
});

test('it wakes a warm-moved imp from its memory on the target', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
  expect(ctx.target.fake.wakes).toHaveLength(1);
});

test('it sends the sessions and services of a warm move in the form an older impd reads', async () => {
  const headers: unknown[] = [];

  const ctx = await setupTest({
    isShared: true,

    hook: makeStubMoveStreamRewrite((frames) => {
      const header = frames.find((frame) => frame.type === MOVE_FRAMES.header);

      invariant(header);

      headers.push(readJsonPayload(header.payload));

      return frames;
    }),
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const paths = ctx.source.storage.resolveImpPaths(created.id);

  const meta = await readSleepMeta(ctx.source.db, paths.impId);

  invariant(meta);

  await seedSleepMeta(ctx.source.db, paths.impId, {
    ...meta,
    sessions: [
      {
        ...buildMockAgentSession({
          name: 'nightly-sync',
          pid: 412,
          argv: ['rsync', '-a', 'src/', 'dst/'],
          state: 'running',
          attached: false,
          cols: 120,
          rows: 40,
          startedUnixMs: 1_760_000_000_000,
        }),
        observedUnixMs: 1_760_000_090_000,
      },
    ],
    services: create(ServicesListSchema, {
      services: [{ name: 'web', state: 'running', pid: 77, restarts: 2 }],
      imageUser: 'app',
    }),
  });

  await ctx.runMove('dev');

  const OlderSessionSchema = z.object({
    name: z.string(),
    pid: z.int(),
    argv: z.array(z.string()),
    state: z.enum(['running', 'exited']),
    attached: z.boolean(),
    cols: z.int(),
    rows: z.int(),
    started_unix_ms: z.int(),
    observed_unix_ms: z.int().optional(),
  });

  const OlderServiceSchema = z.object({
    name: z.string(),
    state: z.enum(['starting', 'running', 'backoff', 'stopped', 'exited']),
    pid: z.int().optional(),
    restarts: z.int().nonnegative(),
  });

  const OlderMetaSchema = z.object({
    sessions: z.array(OlderSessionSchema),
    services: z.object({
      services: z.array(OlderServiceSchema),
      image_user: z.string().optional(),
    }),
  });

  const older = z.object({ warm: z.object({ meta: OlderMetaSchema }) }).parse(headers[0]);

  expect(headers).toHaveLength(1);

  expect(older.warm.meta.sessions).toStrictEqual([
    {
      name: 'nightly-sync',
      pid: 412,
      argv: ['rsync', '-a', 'src/', 'dst/'],
      state: 'running',
      attached: false,
      cols: 120,
      rows: 40,
      started_unix_ms: 1_760_000_000_000,
      observed_unix_ms: 1_760_000_090_000,
    },
  ]);

  expect(older.warm.meta.services).toStrictEqual({
    services: [{ name: 'web', state: 'running', pid: 77, restarts: 2 }],
    image_user: 'app',
  });
});

test("it keeps each session's observed time through a warm move", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  await seedImpMemory(ctx.source, created.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const status = await ctx.runMove('dev');
  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(status).toMatchObject({ isDone: true, error: null });
  expect(moved).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});

test('it lets the first wake on the target hold the memory an elastic imp had plugged', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  await ctx.sourceApp.client.imps.create({ name: 'first', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

test('it refuses a warm move naming each fact the target lacks, and leaves the imp asleep', async () => {
  const ctx = await setupTest({ isShared: false });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const facts = await ctx.targetApp.client.moves.facts();

  const prepared = ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    target: { ...facts, cpuFlags: 'other-flags', brokerPort: 9999 },
  });

  expect(prepared).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toIncludeMultiple([
      'IMP_DATA_DIR differs',
      'the CPU flags differ',
      'IMP_BROKER_PORT differs',
      'impz move --stop moves it cold',
    ]),
  });

  const after = await readImpByName(ctx.source.db, 'dev');

  expect(after).toMatchObject({ state: 'sleeping', moveState: null });
});

test('it refuses a warm move of a fork whose first wake has not run, and leaves it asleep', async () => {
  const ctx = await setupTest({
    isShared: false,
    source: {
      cgroups: buildStubCpuCgroups().cgroups,
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true', IMP_MEMORY_FORKS: 'true' },
    },
  });

  ctx.source.fake.agent.version = '0.22.0';

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const facts = await ctx.targetApp.client.moves.facts();

  const prepared = ctx.sourceApp.client.moves.prepare({ name: 'copy', target: facts });

  expect(prepared).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toIncludeMultiple([
      'its memory is a fork whose first wake has not run',
      'impz move --stop moves it cold',
    ]),
  });

  const after = await readImpByName(ctx.source.db, 'copy');

  expect(after).toMatchObject({ state: 'sleeping', moveState: null });
});

test('it refuses a warm receive whose snapshot facts the target does not share', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    target: await ctx.targetApp.client.moves.facts(),
  });

  invariant(plan.warm);

  expect(
    ctx.targetApp.client.moves.receive({
      from: ctx.sourceIssuer,
      name: 'dev',
      bytes: plan.bytes,
      warm: { ...plan.warm, snapshot: { ...plan.warm.snapshot, cpuModel: 'Other CPU' } },
    }),
  ).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('the CPU differs'),
  });
});

test('it refuses a second warm receive for the slot a ticket holds', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    target: await ctx.targetApp.client.moves.facts(),
  });

  invariant(plan.warm);

  await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
    warm: plan.warm,
  });

  expect(
    ctx.targetApp.client.moves.receive({
      from: ctx.sourceIssuer,
      name: 'other',
      bytes: plan.bytes,
      warm: plan.warm,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('it keeps the slot a warm ticket holds from a new imp on the target', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);
  await createUbuntuImage(ctx.target);

  await ctx.sourceApp.client.imps.create({ name: 'first', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    target: await ctx.targetApp.client.moves.facts(),
  });

  invariant(plan.warm);

  await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
    warm: plan.warm,
  });

  const first = await ctx.targetApp.client.imps.create({ name: 'a', image: 'ubuntu' });
  const second = await ctx.targetApp.client.imps.create({ name: 'b', image: 'ubuntu' });

  expect(first.slot).toBe(0);
  expect(second.slot).toBe(2);
});

test('it refuses a commit with the memory snapshot incomplete, and the source keeps its copy', async () => {
  const state: { impId: string | null } = { impId: null };

  const targetRef: { read: (impId: string) => Promise<{ memFile: string } | null> } = {
    read: () => Promise.resolve(null),
  };

  const ctx = await setupTest({
    isShared: true,

    hook: async (request, forward) => {
      if (new URL(request.url).pathname === '/move/commit' && state.impId !== null) {
        const memory = await targetRef.read(state.impId);

        if (memory !== null) {
          rmSync(memory.memFile, { force: true });
        }
      }

      return forward();
    },
  });

  targetRef.read = (impId) => readSleepFiles(ctx.target, impId);

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  state.impId = created.id;

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');
  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toInclude('the received memory snapshot is not complete');
  expect(staged).toMatchObject({ moveState: 'receiving' });
  expect(kept).toMatchObject({ moveState: 'moved', state: 'sleeping' });

  const sleptFiles = await readSleepFiles(ctx.source, created.id);

  expect(sleptFiles).not.toBeNull();
});

test('it refuses a warm stream whose header names another slot than its ticket keeps', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        invariant(header.warm);

        return buildJsonMoveFrame(MOVE_FRAMES.header, {
          ...header,
          warm: { ...header.warm, move: { ...header.warm.move, slot: header.warm.move.slot + 1 } },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toInclude(`the ticket keeps slot ${String(created.slot)}, not this one`);
  expect(staged).toBeUndefined();
});

test('it refuses a cold stream on the ticket of a warm move', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        return buildJsonMoveFrame(MOVE_FRAMES.header, { ...header, warm: null });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toInclude('the ticket is for a warm move, and the stream is cold');
  expect(staged).toBeUndefined();
});

test('it refuses a warm stream whose header names facts the target does not share', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        invariant(header.warm);

        const move = header.warm.move;

        return buildJsonMoveFrame(MOVE_FRAMES.header, {
          ...header,
          warm: {
            ...header.warm,
            move: { ...move, snapshot: { ...move.snapshot, cpuFlags: 'other-flags' } },
          },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toInclude('this host cannot load the memory: the CPU flags differ');
  expect(staged).toBeUndefined();
});

test('it refuses a warm stream whose snapshot record the target cannot load', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: makeStubMoveStreamRewrite((frames) =>
      frames.map((frame) => {
        if (frame.type !== MOVE_FRAMES.header) {
          return frame;
        }

        const header = MoveHeaderSchema.parse(readJsonPayload(frame.payload));

        invariant(header.warm);

        return buildJsonMoveFrame(MOVE_FRAMES.header, {
          ...header,
          warm: { ...header.warm, meta: { ...header.warm.meta, hostKernel: '0.0.1' } },
        });
      }),
    ),
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');

  const kernel = ctx.target.readIdentity().hostKernel;

  expect(status.error).toInclude(
    `the memory snapshot cannot load here: hostKernel changed (0.0.1 → ${kernel})`,
  );

  expect(staged).toBeUndefined();

  const sleptMeta = await readSleepMeta(ctx.target.db, created.id);

  expect(sleptMeta).toBeNull();
});

test('it fails a warm send whose snapshot record went missing after the prepare', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const plan = await ctx.sourceApp.client.moves.prepare({
    name: 'dev',
    target: await ctx.targetApp.client.moves.facts(),
  });

  invariant(plan.warm);

  const ticket = await ctx.targetApp.client.moves.receive({
    from: ctx.sourceIssuer,
    name: 'dev',
    bytes: plan.bytes,
    warm: plan.warm,
  });

  const sourceMemory = await readSleepFiles(ctx.source, created.id);

  invariant(sourceMemory);
  rmSync(sourceMemory.memFile);

  await ctx.sourceApp.client.moves.send({
    peer: ctx.targetIssuer,
    name: 'dev',
    to: ticket.peerUrl,
    ticket: ticket.ticket,
  });

  const status = await ctx.waitForMove('dev');

  expect(status.error).toInclude('dev has no memory snapshot to move');
});

test("it installs the target's broker CA once at the first wake after a warm move", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

test('it refuses a system drive the target lacks whose sum is not its name', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: async (request, forward, hosts) => {
      const response = await forward();

      if (!request.url.endsWith('/move/offer')) {
        return response;
      }

      const body: unknown = await response.json();

      const offer = MoveOfferReplySchema.parse(body);

      return hosts.signAnswer(Response.json({ ...offer, needsSystemDrive: true }));
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  // the snapshot names the drive at the target's path, which the sender reads and sends
  writeFileSync(ctx.target.readIdentity().systemDrivePath, 'not the drive that the name hashes');

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');
  const isFree = await probeSlotFree(ctx.target.db, created.slot, ctx.target.now());
  const kept = await readImpByName(ctx.source.db, 'dev');

  expect(status.error).toInclude('the system drive does not match its sha256');
  expect(staged).toBeUndefined();
  expect(isFree).toBe(true);
  expect(kept).toMatchObject({ state: 'sleeping', moveState: null });
});

test("it refuses a snapshot that opens a drive off the target's own path, and frees the slot with no abort", async () => {
  const refusals: string[] = [];

  const ctx = await setupTest({
    isShared: true,

    hook: async (request, forward) => {
      if (request.url.endsWith('/move/abort')) {
        throw new Error('the source is gone');
      }

      const response = await forward();

      if (request.url.endsWith('/move/receive') && !response.ok) {
        const body = await response.clone().text();

        refusals.push(body);
      }

      return response;
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const vmIdentity = ctx.source.storage.resolveImpPaths(created.id).vmIdentity;
  const vm = VmIdentitySchema.parse(JSON.parse(readFileSync(vmIdentity, 'utf8')));

  writeFileSync(vmIdentity, JSON.stringify({ ...vm, systemDrivePath: '/etc/shadow' }));

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');
  const isFree = await probeSlotFree(ctx.target.db, created.slot, ctx.target.now());

  expect(refusals).toSatisfyAny((body: string) => body.includes("the snapshot's drive is not at"));
  expect(status.error).toInclude('did not confirm the abort');
  expect(staged).toBeUndefined();
  expect(isFree).toBe(true);
});

test('it commits a warm move whose commit was lost on resume, with a reissued ticket', async () => {
  const lost = { commits: 1 };

  const ctx = await setupTest({
    isShared: true,

    hook: (request, forward) => {
      if (request.url.endsWith('/move/commit') && lost.commits > 0) {
        lost.commits -= 1;

        return Promise.reject(new Error('the network dropped the commit'));
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const dropped = await ctx.runMove('dev');
  const ticket = await ctx.targetApp.client.moves.reissue({ from: ctx.sourceIssuer, name: 'dev' });

  const resumed = await ctx.sourceApp.client.moves.resume({
    peer: ctx.targetIssuer,
    name: 'dev',
    ticket: ticket.ticket,
  });

  const moved = await readImpByName(ctx.target.db, 'dev');
  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

  expect(dropped.error).toInclude('dropped the commit');
  expect(resumed.isDone).toBe(true);
  expect(moved).toMatchObject({ slot: created.slot, state: 'sleeping', moveState: null });
  expect(woken.state).toBe('running');
  expect(ctx.target.fake.wakes).toHaveLength(1);
  expect(ctx.commits).toStrictEqual(['dev']);
});

test('it commits a warm move whose target upgraded from an older impd between the memory receipt and the commit', async () => {
  const lost = { commits: 1 };

  const ctx = await setupTest({
    isShared: true,

    hook: (request, forward) => {
      if (request.url.endsWith('/move/commit') && lost.commits > 0) {
        lost.commits -= 1;

        return Promise.reject(new Error('the network dropped the commit'));
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  // the target received the memory as an older impd lays it out, and was upgraded before the commit
  await seedLegacySleepFolder(ctx.target, created.id);

  await ctx.target.restartImpd();

  const ticket = await ctx.targetApp.client.moves.reissue({ from: ctx.sourceIssuer, name: 'dev' });

  const resumed = await ctx.sourceApp.client.moves.resume({
    peer: ctx.targetIssuer,
    name: 'dev',
    ticket: ticket.ticket,
  });

  const moved = await readImpByName(ctx.target.db, 'dev');
  const woken = await ctx.targetApp.client.imps.wake({ name: 'dev' });

  expect({
    isDone: resumed.isDone,
    state: moved?.state,
    moveState: moved?.moveState,
    woken: woken.state,
  }).toStrictEqual({ isDone: true, state: 'sleeping', moveState: null, woken: 'running' });
});

test('it commits a verified warm move warm when the source restarts', async () => {
  const lost = { commits: 1 };

  const ctx = await setupTest({
    isShared: true,

    hook: (request, forward) => {
      if (request.url.endsWith('/move/commit') && lost.commits > 0) {
        lost.commits -= 1;

        return Promise.reject(new Error('the network dropped the commit'));
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.source.moves.recover();

  await waitFor(async () => {
    const gone = await readImpByName(ctx.source.db, 'dev');

    expect(gone).toBeUndefined();
  });

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(moved).toMatchObject({ state: 'sleeping', moveState: null });
});

test('it frees the slot and removes the memory on the target on an abort after the receipt', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: (request, forward) =>
      request.url.endsWith('/move/commit')
        ? Promise.reject(new Error('the network dropped the commit'))
        : forward(),
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const staged = await readImpByName(ctx.target.db, 'dev');
  const isFree = await probeSlotFree(ctx.target.db, created.slot, ctx.target.now());

  expect(staged).toBeUndefined();
  expect(isFree).toBe(true);
  expect(existsSync(ctx.target.storage.resolveImpPaths(created.id).snapshotDir)).toBe(false);
});

test('it leaves the imp asleep on the source to wake there after an abort after the receipt', async () => {
  const ctx = await setupTest({
    isShared: true,

    hook: (request, forward) =>
      request.url.endsWith('/move/commit')
        ? Promise.reject(new Error('the network dropped the commit'))
        : forward(),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');
  await ctx.sourceApp.client.moves.abort({ name: 'dev' });

  const woken = await ctx.sourceApp.client.imps.wake({ name: 'dev' });

  expect(woken.state).toBe('running');
});

test('it removes the memory and frees the slot of a warm stream cut short with no abort', async () => {
  const ctx = await setupTest({
    isShared: true,
    partBytes: 4096,

    hook: (request, forward, hosts) => {
      if (request.url.endsWith('/move/abort')) {
        return Promise.reject(new Error('the source is gone'));
      }

      if (request.headers.get(MOVE_PART_HEADER) === '1') {
        hosts.target.advance(61_000);
      }

      return forward();
    },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  writeFileSync(ctx.source.storage.resolveImpPaths(created.id).disk, 'x'.repeat(64 * 1024));

  const status = await ctx.runMove('dev');
  const staged = await readImpByName(ctx.target.db, 'dev');
  const isFree = await probeSlotFree(ctx.target.db, created.slot, ctx.target.now());

  expect(status.error).toInclude('did not confirm the abort');
  expect(staged).toBeUndefined();
  expect(isFree).toBe(true);
  expect(existsSync(ctx.target.storage.resolveImpPaths(created.id).snapshotDir)).toBe(false);
});

test('it carries a pending disk grow with a warm move', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const slept = await readImpByName(ctx.source.db, 'dev');

  invariant(slept);

  await updateImpDisk(ctx.source.db, created.id, {
    diskBytes: slept.diskBytes,
    isGrowPending: true,
  });

  await ctx.runMove('dev');

  const moved = await readImpByName(ctx.target.db, 'dev');

  expect(moved?.isDiskGrowPending).toBe(true);
});

test('it grows the guest at the first wake on the target after a warm move with a pending grow', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const slept = await readImpByName(ctx.source.db, 'dev');

  invariant(slept);

  await updateImpDisk(ctx.source.db, created.id, {
    diskBytes: slept.diskBytes,
    isGrowPending: true,
  });

  await ctx.runMove('dev');
  await ctx.targetApp.client.imps.wake({ name: 'dev' });

  const grown = await readImpByName(ctx.target.db, 'dev');

  expect(ctx.target.filesystemGrows).toStrictEqual([
    ctx.target.storage.resolveImpPaths(created.id).disk,
  ]);

  expect(ctx.source.filesystemGrows).toStrictEqual([]);
  expect(grown?.isDiskGrowPending).toBe(false);
});

test('it refuses a warm move of an imp whose tap has a MAC from before slot MACs', async () => {
  const ctx = await setupTest({ isShared: true, readTapMac: () => '02:aa:bb:cc:dd:ee' });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const facts = await ctx.targetApp.client.moves.facts();

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev', target: facts })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('has a MAC from before slot MACs'),
  });
});

test('it refuses a warm move of an imp whose tap a host restart took', async () => {
  const ctx = await setupTest({ isShared: true, readTapMac: () => null });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const facts = await ctx.targetApp.client.moves.facts();

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev', target: facts })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('wake it once first'),
  });
});

test("it removes the target's tap for the slot a warm move lands in", async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  expect(ctx.target.removedTaps).toContain(`imp${String(created.slot)}`);
});

test('it refuses a warm move of an imp on a private network', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const network = await writeNetwork(ctx.source.db, 'lab');

  invariant(network);

  await writeMember(ctx.source.db, network.id, created.id);

  const facts = await ctx.targetApp.client.moves.facts();

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev', target: facts })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('it is on private networks (lab)'),
  });
});

test('it carries the cold boots with a warm move', async () => {
  const ctx = await setupTest({ isShared: true });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  await ctx.sourceApp.client.imps.create({ name: 'first', image: 'ubuntu' });

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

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

test('it refuses a warm move of a namespace imp whose tap holds another MAC than its gateway MAC', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
    readNetnsTapMac: () => Promise.resolve('02:aa:bb:cc:dd:ee'),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const facts = await ctx.targetApp.client.moves.facts();

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev', target: facts })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('not the gateway MAC 06:00:0a:00:00:01'),
  });
});

test('it refuses a warm move of a namespace imp whose namespace has no tap', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
    readNetnsTapMac: () => Promise.resolve(null),
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const facts = await ctx.targetApp.client.moves.facts();

  expect(ctx.sourceApp.client.moves.prepare({ name: 'dev', target: facts })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('its namespace has no tap tap0'),
  });
});

test('it reads the namespace tap, not the host tap, of a namespace imp', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
    target: { env: { IMP_GUEST_NETNS: 'true' } },
    readTapMac: () => null,
  });

  await createUbuntuImage(ctx.source);

  await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });
  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');

  expect(status).toMatchObject({ isDone: true, error: null });
});

test('it hands the inside link of a warm-moved namespace imp to the target, which wakes it on that link', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
    target: { env: { IMP_GUEST_NETNS: 'true' } },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });
  await ctx.runMove('dev');

  const stored = await readGuestLink(ctx.target.db, created.id);

  expect(stored).toStrictEqual({
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: null,
    gateway6: null,
  });
});

test('it refuses a warm move of a guest on the fixed link to a target with no namespaces', async () => {
  const ctx = await setupTest({
    isShared: true,
    source: { env: { IMP_GUEST_NETNS: 'true' } },
  });

  await createUbuntuImage(ctx.source);

  const created = await ctx.sourceApp.client.imps.create({ name: 'dev', image: 'ubuntu' });

  await ctx.sourceApp.client.imps.sleep({ name: 'dev' });

  const status = await ctx.runMove('dev');
  const landed = await readImpByName(ctx.target.db, 'dev');

  expect(status.error).toInclude('needs network namespaces');
  expect(landed).toBeUndefined();
  expect(created.name).toBe('dev');
});
