import { expect, test } from 'bun:test';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FRAME_TYPES,
  RequestSchema,
  ServicesListSchema,
  decodeMessageFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { readOperationsOfKind } from '@impz/durable';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { seedImpExposure } from '../../features/public-exposure/test-utils/seed-imp-exposure';
import type { ImpTransaction } from '../../platform/db/open-database';
import { readBrokenInvariants } from '../../test-utils/core/read-broken-invariants';
import { waitForFreeSlots } from '../../test-utils/core/wait-for-free-slots';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../test-utils/platform/build-operation-trace';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestCatalog } from '../../test-utils/platform/create-test-catalog';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import type { PoolCap } from '../../vm/host/host-resources';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { GUEST_LINK } from '../drivers/network/guest-link';
import type { LoggedDatabase } from '../events/open-imp-database';
import { listSleepKeys } from '../files/artifacts/list-sleep-keys';
import { readImpByName } from '../rows/list-imps';
import { CAPTURE_KIND } from './read-open-captures';

interface TestOptions extends Pick<TestImpdOptions, 'openDatabase' | 'boundaries'> {
  readonly guest?: TestImpdOptions['guest'];
  readonly env?: Readonly<Record<string, string>>;
  readonly agentVersion?: string;
  readonly wrapDatabase?: (db: LoggedDatabase) => LoggedDatabase;
  readonly cloneDisk?: (source: string, target: string) => Promise<void>;
  readonly readHugePagePool?: () => { totalMib: number; freeMib: number };
  readonly poolCap?: PoolCap;
}

// An impd that forks memory: a jail and a namespace on, with the setting at its default and an agent that knows the
// new identity
async function setupTest(stack: AsyncDisposableStack, options: Readonly<TestOptions> = {}) {
  const cgroups = buildStubCpuCgroups();

  const ctx = await startTestImpd(stack, {
    cgroups: cgroups.cgroups,
    ...(options.openDatabase !== undefined && { openDatabase: options.openDatabase }),
    ...(options.boundaries !== undefined && { boundaries: options.boundaries }),
    ...(options.guest !== undefined && { guest: options.guest }),
    ...(options.wrapDatabase !== undefined && { wrapDatabase: options.wrapDatabase }),
    ...(options.cloneDisk !== undefined && { cloneDisk: options.cloneDisk }),
    ...(options.readHugePagePool !== undefined && { readHugePagePool: options.readHugePagePool }),
    ...(options.poolCap !== undefined && { poolCap: options.poolCap }),
    env: {
      IMP_JAILER: 'true',
      IMP_GUEST_NETNS: 'true',
      ...options.env,
    },
  });

  ctx.fake.agent.version = options.agentVersion ?? '0.22.0';

  await ctx.createTestImage('ubuntu');

  return Object.assign(ctx, {
    cgroups,

    openAgentProbe: async () => {
      const source = await readImpByName(ctx.db, 'dev');

      invariant(source);

      const requests: string[] = [];

      await ctx.fake.startGuestAgent(
        source.id,
        (socket, frame) => {
          const request = decodeMessageFrame(RequestSchema, frame);

          requests.push(request.op);

          if (request.op === 'services.list') {
            socket.end(
              encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
                services: [],
                imageUser: '0',
              }),
            );
          }
        },
        stack,
      );

      const connection = await ctx.imps.dialImp({ name: 'dev', vmID: source.vmId }).connect(1024);

      stack.defer(() => {
        connection.destroy();
      });

      return { connection, requests, source };
    },
    readCaptures: () => readOperationsOfKind(ctx.db, CAPTURE_KIND),
    readImpState: async (name: string) => {
      const imp = await readImpByName(ctx.db, name);

      return imp?.state;
    },
    readVmState: async (name: string) => {
      const imp = await readImpByName(ctx.db, name);

      if (imp?.vmId === undefined || imp.vmId === null) {
        return null;
      }

      const pid = ctx.fake.findPid(imp.vmId);

      invariant(pid !== null);

      return ctx.fake.readState(pid);
    },

    // a running imp that has slept and woken once, so its dirty pages are tracked
    createWokenDev: async () => {
      const created = await createReadyImp(ctx.client, { name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });
      await ctx.client.imps.wake({ name: 'dev' });

      return created;
    },
  });
}

test('it forks a running imp into a sleeping one that holds its memory', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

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

test('it copies the disk while the source is paused for its memory, and makes the fork from the copy once the source runs on', async () => {
  await using stack = new AsyncDisposableStack();

  const phases: unknown[] = [];
  const source = { readPhase: (): Promise<unknown> => Promise.resolve('no source yet') };

  const ctx = await setupTest(stack, {
    cloneDisk: async (from, to) => {
      const phase = await source.readPhase();

      phases.push(phase);

      await copyFile(from, to);
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  source.readPhase = () => ctx.readVmState('dev');

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  expect(phases).toStrictEqual(['no source yet', 'Paused', 'Running']);
});

test('it keeps lifecycle fields out of a memory fork contribution', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, {
    boundaries: {
      stopParts: [
        {
          name: 'orchard',
          readSnapshotMetadata: () => Promise.resolve({ sessions: [], pluggedMib: 1 }),
        },
      ],
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  const meta = await readSleepMeta(ctx.db, forked.id);

  expect({
    state: forked.state,
    sessions: meta?.sessions,
    pluggedMib: meta?.pluggedMib,
  }).toStrictEqual({ state: 'sleeping', sessions: undefined, pluggedMib: undefined });
});

test('it keeps policy and filtered grants on a memory fork and leaves exposure, checkpoints and the catalog behind', async () => {
  await using stack = new AsyncDisposableStack();

  const catalog = createTestCatalog();

  const ctx = await setupTest(stack, catalog.options);
  const source = await createReadyImp(ctx.client, { name: 'loom' });

  const awakeUntilMs = ctx.now() + 900_000;

  await ctx.client.imps.setPolicy({
    name: source.id,
    policy: { mode: 'box', allow: ['packages.example.test'] },
  });

  await ctx.client.networks.create({ name: 'weavers' });
  await ctx.client.networks.join({ name: source.id, network: 'weavers' });

  await seedImpExposure(ctx.db, source.id, { auth: 'token', user: null, hash: 'example-hash' });

  await ctx.client.secrets.add({ name: 'packages', kind: 'npm', value: 'example-package-token' });

  await ctx.client.grants.add({
    name: source.id,
    secret: 'packages',
    filter: { methods: ['GET'], paths: ['/woven'] },
  });

  await ctx.client.checkpoints.create({ name: source.id, label: 'before-update' });
  await catalog.add(ctx.impd.tableCore, source.id, 'weave');

  await seedAwakeUntil(ctx.impd.tableCore, source.id, awakeUntilMs);

  const fork = await ctx.client.imps.fork({ source: source.id, name: 'loom-copy', memory: true });
  const networks = await ctx.client.networks.list();
  const original = await ctx.client.imps.get({ name: source.id });

  expect({
    state: fork.state,
    public: fork.public,
    grants: await ctx.client.grants.list({ name: fork.id }),
    left: fork.left,
    policy: await ctx.client.imps.policy({ name: fork.id }),
    members: networks.map((network) => [network.name, network.imps]),
    checkpoints: await ctx.client.checkpoints.list({ name: fork.id }),
    copyCatalog: await catalog.list(fork.id),
    holdUntil: fork.holdUntil,
    sourceCatalog: await catalog.list(source.id),
    sourceHold: original.holdUntil,
  }).toStrictEqual({
    state: 'sleeping',
    public: undefined,
    grants: [{ secret: 'packages', filter: { methods: ['GET'], paths: ['/woven'] }, scope: null }],
    left: [{ what: 'exposure', why: 'a fork starts private' }],
    policy: { mode: 'box', allow: ['packages.example.test'] },
    members: [['weavers', ['loom']]],
    checkpoints: [],
    copyCatalog: [],
    holdUntil: undefined,
    sourceCatalog: ['weave'],
    sourceHold: new Date(awakeUntilMs),
  });
});

test('it omits service environment values from the memory fork metadata', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { guest: {} });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.services.add({
    name: 'dev',
    service: { name: 'web', argv: ['httpd'], env: ['MODE=local-value'] },
  });

  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  const meta = await readSleepMeta(ctx.db, forked.id);

  expect(meta?.services?.services[0]?.def?.env).toStrictEqual(['MODE']);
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

  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, options);

  await createReadyImp(ctx.client, { name: 'dev', memoryMib: 6144 });

  await row.arrange(ctx);

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toMatchObject({ code: row.code });

  expect({
    copy: await readImpByName(ctx.db, 'copy'),
    operations: await ctx.readCaptures(),
  }).toStrictEqual({ copy: undefined, operations: [] });

  const vm = await ctx.readVmState('dev');

  expect(vm).not.toBe('Paused');
});

test.each([
  { off: 'the setting', env: { IMP_MEMORY_FORKS: 'false' } },
  { off: 'jails', env: { IMP_JAILER: 'false' } },
  { off: 'namespaces', env: { IMP_GUEST_NETNS: 'false' } },
])('it refuses a memory fork while $off is off, and a disk fork still works', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, { env: row.env });

  await createReadyImp(ctx.client, { name: 'dev' });

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const disk = await ctx.client.imps.fork({ source: 'dev', name: 'disk-copy' });

  expect(disk.name).toBe('disk-copy');
});

test('it refuses a memory fork of a checkpoint', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'one' });

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'one', memory: true }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it gives a memory fork the HTTP port of its source', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev', httpPort: 3000 });

  const forked = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  expect(forked.httpPort).toBe(3000);
});

test('it ends the open agent connections of a source after a fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  const probe = await ctx.openAgentProbe();

  const snapshot = ctx.fake.holdCall('writeMemory', 'after');
  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await snapshot.reached;

  const openAtSnapshot = !probe.connection.destroyed;

  snapshot.release();

  const fork = await forking;

  const closed = probe.connection.destroyed;

  const meta = await readSleepMeta(ctx.db, fork.id);

  expect({
    requests: probe.requests,
    openAtSnapshot,
    closed,
    fork: fork.state,
    services: meta?.services?.services,
  }).toStrictEqual({
    requests: ['services.list'],
    openAtSnapshot: true,
    closed: true,
    fork: 'sleeping',
    services: [],
  });
});

test('it ends the open agent connections of a source when the disk clone fails after the snapshot', async () => {
  await using stack = new AsyncDisposableStack();

  const failures = { isCloneFailing: false, openAtFailure: false };

  const ctx = await setupTest(stack, {
    cloneDisk: async (source, target) => {
      if (failures.isCloneFailing) {
        failures.openAtFailure = !probe.connection.destroyed;
        throw new Error('the disk clone failed');
      }

      await copyFile(source, target);
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  const probe = await ctx.openAgentProbe();

  failures.isCloneFailing = true;

  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await expect(forking).rejects.toThrow();

  expect({
    requests: probe.requests,
    openAtFailure: failures.openAtFailure,
    closed: probe.connection.destroyed,
    snapshots: ctx.fake.snapshotTypes.length,
    source: await ctx.readImpState('dev'),
    vm: await ctx.readVmState('dev'),
    copy: await ctx.readImpState('copy'),
  }).toStrictEqual({
    requests: ['services.list'],
    openAtFailure: true,
    closed: true,
    snapshots: 1,
    source: 'running',
    vm: 'Running',
    copy: undefined,
  });
});

test('it ends the open agent connections of a source when the commit fails after the snapshot', async () => {
  await using stack = new AsyncDisposableStack();

  const failures = { openAtFailure: false };

  const ctx = await setupTest(stack, {
    // a transaction that would publish the capture rolls back, as a failed commit does
    wrapDatabase: (db) =>
      new Proxy(db, {
        get: (target, property) => {
          if (property !== 'transaction') {
            const value: unknown = Reflect.get(target, property, target);
            const bound: unknown = typeof value === 'function' ? value.bind(target) : value;

            return bound;
          }

          return () => ({
            execute: <T>(run: (trx: ImpTransaction) => Promise<T>) =>
              target.transaction().execute(async (trx) => {
                const result = await run(trx);

                const published = await trx
                  .selectFrom('artifacts')
                  .select('id')
                  .where('id', 'like', 'tpl-%')
                  .executeTakeFirst();

                if (published !== undefined) {
                  failures.openAtFailure = !probe.connection.destroyed;
                  throw new Error('the commit failed');
                }

                return result;
              }),
          });
        },
      }),
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  const probe = await ctx.openAgentProbe();

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toThrow();

  expect({
    requests: probe.requests,
    openAtFailure: failures.openAtFailure,
    closed: probe.connection.destroyed,
    snapshots: ctx.fake.snapshotTypes.length,
    source: await ctx.readImpState('dev'),
    vm: await ctx.readVmState('dev'),
    copy: await ctx.readImpState('copy'),
  }).toStrictEqual({
    requests: ['services.list'],
    openAtFailure: true,
    closed: true,
    snapshots: 1,
    source: 'running',
    vm: 'Running',
    copy: undefined,
  });
});

test('it keeps the open agent connections of a source when the fork fails before it calls the snapshot', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const probe = await ctx.openAgentProbe();

  // the pause has landed and the snapshot has not begun: a folder lies where its marker goes
  const snapshots = ctx.fake.snapshotTypes.length;
  const hold = ctx.fake.holdCall('pause', 'after');
  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await hold.reached;

  const openAtPause = !probe.connection.destroyed;

  try {
    await mkdir(join(buildImpPaths(ctx.dataDir, probe.source.id).snapshotDir, 'mem.base-lost'));
  } finally {
    hold.release();
  }

  await expect(forking).rejects.toThrow();

  expect({
    requests: probe.requests,
    openAtPause,
    closed: probe.connection.destroyed,
    snapshots: ctx.fake.snapshotTypes.length - snapshots,
    copy: await ctx.readImpState('copy'),
    source: await ctx.readImpState('dev'),
    vm: await ctx.readVmState('dev'),
  }).toStrictEqual({
    requests: ['services.list'],
    openAtPause: true,
    closed: false,
    snapshots: 0,
    copy: undefined,
    source: 'running',
    vm: 'Running',
  });
});

test('it saves memory without service metadata when the services list times out', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const source = await createReadyImp(ctx.client, { name: 'dev' });

  // Leave the request open until the guest services deadline expires.
  const agent = await ctx.fake.startGuestAgent(source.id, () => {}, stack);
  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  const meta = await readSleepMeta(ctx.db, fork.id);

  expect({
    hasMetadata: meta !== null,
    requests: agent.received.map((frame) => decodeMessageFrame(RequestSchema, frame).op),
    fork: fork.state,
    services: meta?.services,
  }).toStrictEqual({
    hasMetadata: true,
    requests: ['services.list'],
    fork: 'sleeping',
    services: undefined,
  });
});

test('it stops a source that its VM refuses to resume twice after a fork, and leaves no fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('guestResume', 'fail', 'fail');

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toThrow();

  expect({
    source: await ctx.readImpState('dev'),
    vms: ctx.fake.alive.size,
    copy: await ctx.readImpState('copy'),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({ source: 'stopped', vms: 0, copy: undefined, broken: [] });
});

test('it keeps a source running when its VM resumes on the second try after a fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('guestResume', 'fail');

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toThrow();

  expect({
    source: await ctx.readImpState('dev'),
    vm: await ctx.readVmState('dev'),
    copy: await ctx.readImpState('copy'),
  }).toStrictEqual({ source: 'running', vm: 'Running', copy: undefined });
});

test('it holds the room for the memory file until the fork has written it', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  const source = await readImpByName(ctx.db, 'dev');

  invariant(source);

  const writeHold = ctx.fake.holdCall('writeMemory', 'before');
  const forking = ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await writeHold.reached;

  const during = await ctx.diskBudget.readStatus();

  writeHold.release();

  await forking;

  const after = await ctx.diskBudget.readStatus();

  expect({ during: during.pendingBytes, after: after.pendingBytes }).toStrictEqual({
    during: source.memoryMib * 1024 * 1024,
    after: 0,
  });
});

test('it charges the memory of a fork to the fork and none to its source', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const source = await readImpByName(ctx.db, 'dev');
  const copy = await readImpByName(ctx.db, 'copy');

  invariant(source);
  invariant(copy);

  const copyKeys = await listSleepKeys(ctx.db, copy.id);

  expect({
    source: await listSleepKeys(ctx.db, source.id),
    copy: copyKeys.length,
  }).toStrictEqual({ source: [], copy: 1 });
});

test('it takes a full snapshot of a woken source on its next sleep after a fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();
  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect(ctx.fake.snapshotTypes).toStrictEqual(['Full', 'Diff', 'Full']);
});

test('it takes a diff for the first fork of a woken source and a full snapshot for the second fork and the sleep', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await ctx.createWokenDev();

  const created = await readImpByName(ctx.db, 'dev');

  invariant(created);

  await ctx.client.imps.fork({ source: 'dev', name: 'first', memory: true });
  await ctx.client.imps.fork({ source: 'dev', name: 'second', memory: true });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect({
    snapshots: ctx.fake.snapshotTypes,
    marker:
      Bun.file(`${buildImpPaths(ctx.dataDir, created.id).snapshotDir}/mem.base-lost`).size > 0,
  }).toStrictEqual({ snapshots: ['Full', 'Diff', 'Full', 'Full'], marker: true });
});

test('it forks a woken source on 2 MiB pages with a diff, leaves no marker, and sleeps it with a diff', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, {
    env: { IMP_HUGE_PAGES: '2M' },
    readHugePagePool: () => ({ totalMib: 4096, freeMib: 4096 }),
  });

  await ctx.createWokenDev();

  const source = await readImpByName(ctx.db, 'dev');

  invariant(source);

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect({
    wakes: ctx.fake.wakePlans.map((plan) => plan.hugePages),
    snapshots: ctx.fake.snapshotTypes,
    marker: await Bun.file(
      `${buildImpPaths(ctx.dataDir, source.id).snapshotDir}/mem.base-lost`,
    ).exists(),
  }).toStrictEqual({ wakes: ['2M'], snapshots: ['Diff', 'Diff', 'Diff'], marker: false });
});

test('it forks a source that never slept with a full snapshot and leaves no marker', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  expect({
    snapshots: ctx.fake.snapshotTypes,
    marker: await Bun.file(
      `${buildImpPaths(ctx.dataDir, created.id).snapshotDir}/mem.base-lost`,
    ).exists(),
  }).toStrictEqual({ snapshots: ['Full'], marker: false });
});

test('it wakes a fork as a claim wake on a claiming lease, and patches its drive before the guest runs', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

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
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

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
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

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

test('it boots a fork fresh on its first wake once namespaces are off, and never loads its memory', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  // impd starts without namespaces only when no slot holds one
  await ctx.client.imps.remove({ name: 'dev' });

  await waitForFreeSlots(ctx.db);

  const loadsBefore = ctx.fake.loads.length;

  await ctx.restartImpd(undefined, { env: { IMP_GUEST_NETNS: 'false' } });

  const woken = await ctx.client.imps.wake({ name: 'copy' });

  expect({
    state: woken.state,
    loads: ctx.fake.loads.length - loadsBefore,
    boots: ctx.fake.boots.filter((boot) => boot.hostname === 'copy').length,
  }).toStrictEqual({ state: 'running', loads: 0, boots: 1 });
});

test('it never loads the memory of a fork when a restart with jails off resumes its queued first wake', async () => {
  await using stack = new AsyncDisposableStack();

  // the cut falls right after the wake's operation is queued, before its launch
  const killer = buildOperationKiller({ stopAt: 'unarmed', moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const trace = buildOperationTrace(ctx.db);
  const resumesBefore = ctx.fake.resumes.length;

  killer.arm(1);

  ignoreRejection(
    ctx.client.imps.wake({ name: 'copy' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  expect(trace.read()).toStrictEqual({
    writes: ['vm.claim-wake queued'],
    rolledBack: [],
  });

  expect(ctx.fake.resumes).toHaveLength(resumesBefore);
  expect(ctx.fake.loads).toHaveLength(0);

  const loadsAtCut = ctx.fake.loads.length;

  await ctx.restartImpd(undefined, { env: { IMP_JAILER: 'false' } });

  const woken = await ctx.client.imps.wake({ name: 'copy' });

  expect({
    state: woken.state,
    loads: ctx.fake.loads.length - loadsAtCut,
    boots: ctx.fake.boots.filter((boot) => boot.hostname === 'copy').length,
  }).toStrictEqual({ state: 'running', loads: 0, boots: 1 });
});

test('it clears the pending identity reset of a fork whose claim committed before impd died', async () => {
  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: 'after-commit',
  });

  await using baselineStack = new AsyncDisposableStack();

  const baselineCtx = await setupTest(baselineStack, { wrapDatabase: baseline.wrap });

  await createReadyImp(baselineCtx.client, { name: 'dev' });

  await baselineCtx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const setupWrites = baseline.countWrites();

  await baselineCtx.client.imps.wake({ name: 'copy' });

  const wakeWrites = baseline.countWrites() - setupWrites;

  await using stack = new AsyncDisposableStack();

  // the cut falls after the commit that made the imp running, before the wake's caller ran on
  const killer = buildOperationKiller({
    stopAt: setupWrites + wakeWrites - 1,
    moment: 'after-commit',
  });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const trace = buildOperationTrace(ctx.db);

  ignoreRejection(
    ctx.client.imps.wake({ name: 'copy' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await killer.stopped;

  const cut = trace.read();

  expect(cut.writes.at(-1)).toBe('claimGuest succeeded');
  expect(cut.rolledBack).toStrictEqual([]);

  await ctx.restartImpd();

  const copy = await readImpByName(ctx.db, 'copy');

  expect({
    state: copy?.state,
    isIdentityResetPending: copy?.isIdentityResetPending,
    claims: ctx.fake.reidentifies.length,
  }).toStrictEqual({ state: 'running', isIdentityResetPending: false, claims: 1 });
});

test('it wakes a fork made while the setting was on once the setting is off', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.restartImpd(undefined, { env: { IMP_MEMORY_FORKS: 'false' } });

  const woken = await ctx.client.imps.wake({ name: 'copy' });

  expect({ state: woken.state, claims: ctx.fake.reidentifies.length }).toStrictEqual({
    state: 'running',
    claims: 1,
  });
});

test('it patches the drive of a fork before the guest resumes when a restart cut its first wake between the load and the resume', async () => {
  await using stack = new AsyncDisposableStack();

  // the cut falls after the load step ends and before the resume step starts
  const killer = buildOperationKiller({ stopAt: 'unarmed', moment: 'after-commit' });

  const ctx = await setupTest(stack, { wrapDatabase: killer.wrap });

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  const trace = buildOperationTrace(ctx.db);
  const resumesBefore = ctx.fake.resumes.length;

  killer.arm(6);

  ignoreRejection(
    ctx.client.imps.wake({ name: 'copy' }),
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
    ],
    rolledBack: [],
  });

  expect(ctx.fake.resumes).toHaveLength(resumesBefore);

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const loadsAtCut = ctx.fake.loads.length;
  const resumesAtCut = ctx.fake.resumes.length;

  await ctx.restartImpd();

  const paths = buildImpPaths(ctx.dataDir, copy.id);

  expect({
    loadsAtCut,
    state: await ctx.readImpState('copy'),
    patched: ctx.fake.resumes.slice(resumesAtCut).map((resume) => resume.patchedDisk),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    loadsAtCut: 1,
    state: 'running',
    patched: [paths.disk],
    broken: [],
  });
});

test('it writes restoredFrom fork on the first wake of a fork, and nothing on a plain wake', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });
  await ctx.client.imps.wake({ name: 'copy' });
  await ctx.client.imps.sleep({ name: 'copy' });
  await ctx.client.imps.wake({ name: 'copy' });

  const logID = await ctx.db.log.readLogID();
  const page = await ctx.client.events.list({ after: 0, logID, limit: 1000 });

  const woke = page.events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.reason === 'woke' && event.imp.name === 'copy'
      ? [event.detail?.restoredFrom]
      : [],
  );

  expect(woke).toStrictEqual(['fork', undefined]);
});

test('it fails the memory fork of an elastic pool imp whose full snapshot the pool has no room for, and leaves it running', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack, {
    env: { IMP_HUGE_PAGES: '2M', IMP_ELASTIC_POOL_PAGES: 'on' },
    readHugePagePool: () => ({ totalMib: 512, freeMib: 512 }),
    poolCap: { setMib: () => true, probeCapped: () => Promise.resolve(true) },
  });

  const created = await createReadyImp(ctx.client, {
    name: 'dev',
    memoryMib: 256,
    maxMemoryMib: 768,
  });

  // a guest with memory plugged, whose whole region a full snapshot may read
  ctx.fake.guestMemory.set(buildTestVmPaths(ctx.dataDir, created.id).directory, {
    baseMib: 256,
    pluggedMib: 128,
    requestedMib: 128,
    usedMib: 100,
    unplugFloorMib: 128,
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  // with the memory it woke from gone from the disk, the guest has no base for a diff
  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  await rm(files.memFile);

  await expect(
    ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true }),
  ).rejects.toMatchObject({ code: 'RAM_BUDGET_EXCEEDED' });

  const state = await ctx.readImpState('dev');

  expect(state).toBe('running');
});

test.each([{ memory: false }, { memory: true }])(
  'it takes only the expected source turn while forking with memory $memory',
  async (options) => {
    const logs = captureImpdLogs();

    const stack = new AsyncDisposableStack();

    try {
      const ctx = await setupTest(stack);

      await createReadyImp(ctx.client, { name: 'pine' });

      await ctx.client.imps.fork({ source: 'pine', name: 'larch', ...options });
    } finally {
      await stack.disposeAsync();
    }

    expect(logs.filter((line) => line.includes('nested wait'))).toStrictEqual([]);
  },
);

test('it retries pending disk growth on the first wake of a memory fork', async () => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest(stack);

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('grow', 'fail');

  await expect(withNamedImp(ctx.db, 'dev', (ask) => ctx.imps.resizeDisk(ask, 8))).rejects.toThrow(
    'the disk grew',
  );

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', memory: true });

  await ctx.client.imps.wake({ name: 'copy' });

  expect(ctx.fake.grows.at(-1)).toStrictEqual({
    disk: buildImpPaths(ctx.dataDir, fork.id).disk,
    diskBytes: 8 * 1024 ** 2,
  });
});
