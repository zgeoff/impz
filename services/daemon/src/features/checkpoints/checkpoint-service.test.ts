import { expect, mock, onTestFinished, spyOn, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOpenOperations, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startStubServiceAgent } from '@impz/testing/stand-in/vm/start-stub-service-agent';
import { hookSQLiteStatements } from '@zgeoff/mcp-auth/testing';
import { toSettledResult } from '@zgeoff/std';
import { peek } from 'bun';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { readDiskHeldArtifactIds } from '../../core/life/restore/read-disk-held-artifact-ids';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { parseOperationPrincipal } from '../../platform/caller/parse-operation-principal';
import { createImage } from '../../platform/db/create-image';
import { createImp, readImpById, readImpByName } from '../../platform/db/list-imps';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/imp-ops/seed-adopted-checkpoint';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { buildKillPoints } from '../../test-utils/platform/build-kill-points';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestCatalog } from '../../test-utils/platform/create-test-catalog';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedImageContent } from '../../test-utils/platform/seed-image-content';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubZfs } from '../../test-utils/vm/build-stub-zfs';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { readSleepMeta } from '../../test-utils/vm/read-sleep-meta';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { seedLegacyCheckpointFiles } from '../../test-utils/vm/seed-legacy-checkpoint-files';
import { seedLegacyZfsCheckpoint } from '../../test-utils/vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../../test-utils/vm/seed-legacy-zfs-image';
import { sendFreeze, sendThawProof } from '../../vm/agent-client/send-agent-request';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { diskDeadline } from '../../vm/storage/disk-deadline';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { createFork } from '../forks/create-fork';
import { listCheckpoints, readCheckpoint, readCheckpointById } from './checkpoint-record';
import { createCheckpointService, isValidCheckpointLabel } from './checkpoint-service';

interface SetupOptions extends Pick<
  TestImpdOptions,
  'guest' | 'openDatabase' | 'boundaries' | 'cgroups'
> {
  readonly storage: 'xfs' | 'zfs';
  readonly env?: Readonly<Record<string, string>>;
}

async function setupTest(options: SetupOptions) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'checkpoint-service-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const events: string[] = [];
  const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const cloneDisk = mock((source: string, target: string) => copyFile(source, target));

  const storages = {
    xfs: () =>
      createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => {
          events.push(`clone ${source.slice(dataDir.length)}`);

          return cloneDisk(source, target);
        },
      }),

    zfs: () =>
      createZfsBackend({
        dataDir,
        root: 'tank/imp',
        run: zfs.run,
        streams: zfs.streams,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
      }),
  };

  const freezer = {
    freeze: mock(() => {
      events.push('freeze');

      return Promise.resolve();
    }),
    thaw: mock(() => {
      events.push('thaw');

      return Promise.resolve();
    }),
  };

  const harness = await startTestImpd(stack, {
    dataDir,
    createStorage: storages[options.storage],
    ...(options.env !== undefined && { env: options.env }),
    ...(options.openDatabase !== undefined && { openDatabase: options.openDatabase }),
    ...(options.cgroups !== undefined && { cgroups: options.cgroups }),
    boundaries: { ...options.boundaries, ...(options.guest === undefined && { freezer }) },
    ...(options.guest !== undefined && { guest: options.guest }),
  });

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  // waits where a fork has its source, and its own imp doesn't exist yet
  const waitForRelease = async (): Promise<void> => {
    reached.resolve();

    await release.promise;
  };

  const imps = {
    ...harness.impd.imps,
    createImp: async (input: Parameters<typeof harness.impd.imps.createImp>[0]) => {
      await waitForRelease();

      return harness.impd.imps.createImp(input);
    },
  };

  const creates = harness.impd.governed.creates;
  const capture = harness.impd.governed.capture.forImps(harness.imps, harness.diskBudget);

  const forkImp = createFork({
    db: harness.db,
    withImp: harness.impd.imps.withImp,
    toApi: harness.impd.imps.toApi,
    requireCreatable: creates.requireCreatable,
    runCreate: async (request) => {
      await waitForRelease();

      return creates.runCreate(request);
    },
    captureDisk: capture.captureDisk,
    capturePaused: capture.capturePaused,
    findCheckpoint: readCheckpoint,
    readPartState: harness.storage.readPartState,
    dropFiles: harness.impd.files.dropFiles,
    transact: harness.impd.backupWork.transactions.transact,
    hold: harness.impd.forkHold,
    holdServicePorts: harness.impd.holdServicePorts,
    requireLiveCredential,
    now: Date.now,
  });

  const checkpoints = createCheckpointService({
    startRestore: creates.startRestore,
    captureCheckpoint: capture.captureCheckpoint,
    forkImp,
    config: harness.config,
    db: harness.db,
    artifacts: harness.artifacts,
    readRetention: () => () => Promise.resolve(),
    imps,
    storage: harness.storage,
    diskBudget: harness.impd.diskBudget,
  });

  const readStorageKey = async (id: string): Promise<string> => {
    const checkpoint = await readCheckpointById(harness.db, id);

    invariant(checkpoint, `checkpoint ${id} did not publish`);

    return checkpoint.storageKey;
  };

  return Object.assign(harness, {
    cloneDisk,
    readStorageKey,
    openCheckpointDisk: async (id: string) => {
      const key = await readStorageKey(id);

      return harness.storage.openPart(key, 'disk');
    },
    events,
    freezer,
    zfs,
    gatedCheckpoints: checkpoints,
    reached: reached.promise,
    release: () => {
      release.resolve();
    },
  });
}

test.each([
  ['cp-abc', false],
  ['clean', true],
])('it judges the label %s valid: %p', (label, isValid) => {
  expect(isValidCheckpointLabel(label)).toBe(isValid);
});

test('it freezes a running imp around the clone and records the checkpoint', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const seen = ctx.events.length;

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
  );

  const disk = await ctx.openCheckpointDisk(checkpoint.id);
  const listed = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'dev' });
  const key = await ctx.readStorageKey(checkpoint.id);

  expect(ctx.events.slice(seen)).toStrictEqual([
    'freeze',
    `clone /imps/${imp.id}/disk.ext4`,
    'thaw',
  ]);

  expect(checkpoint).toMatchObject({ label: 'clean' });
  expect(key).not.toBe(checkpoint.id);
  expect(readFileSync(disk, 'utf8')).toBe('rootfs');
  expect(listed).toStrictEqual([checkpoint]);
});

test('it clones a stopped imp without freezing it', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await ctx.impd.imps.stopImp({ kind: 'name', name: 'dev' });

  const seen = ctx.events.length;

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    undefined,
  );

  expect(ctx.events.slice(seen)).toStrictEqual([`clone /imps/${imp.id}/disk.ext4`]);
  expect(checkpoint.label).toBeUndefined();
});

test('it takes a checkpoint of a sleeping imp and leaves it awake', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const target = { kind: 'name', name: 'dev' } as const;

  await ctx.impd.imps.sleepImp(target);

  const sleeping = await readImpById(ctx.db, imp.id);

  invariant(sleeping?.state === 'sleeping');

  const seen = ctx.events.length;

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(target, 'clean');
  const awake = await readImpById(ctx.db, imp.id);

  expect({
    state: awake?.state,
    checkpoints: await ctx.impd.checkpoints.listCheckpoints(target),
    events: ctx.events.slice(seen),
  }).toStrictEqual({
    state: 'running',
    checkpoints: [checkpoint],
    events: ['freeze', `clone /imps/${imp.id}/disk.ext4`, 'thaw'],
  });
});

test('it attempts to thaw and leaves no checkpoint when the guest refuses to freeze', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const target = { kind: 'name', name: 'dev' } as const;
  const seen = ctx.events.length;

  ctx.freezer.freeze.mockRejectedValue(new Error('the guest refused to freeze'));

  await expect(ctx.impd.checkpoints.createCheckpoint(target, 'clean')).rejects.toThrow(
    'the guest refused to freeze',
  );

  expect({
    events: ctx.events.slice(seen),
    checkpoints: await ctx.impd.checkpoints.listCheckpoints(target),
    keys: readStoredArtifactKeys(ctx.dataDir),
  }).toStrictEqual({ events: ['thaw'], checkpoints: [], keys: [] });
});

test('it refuses the reserved sleep label before freezing a checkpoint', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await expect(
    ctx.client.checkpoints.create({ name: 'dev', label: 'sleep' }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a label must not be sleep',
  });

  expect(ctx.freezer.freeze).not.toHaveBeenCalled();
});

test('it lets a scoped manager see and cancel their checkpoint while its copy is active', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const token = await ctx.client.tokens.create({ name: 'manager', scope: 'manage', imps: ['dev'] });

  const caller = ctx.buildClient(token.secret);

  const row = await ctx.db
    .selectFrom('tokens')
    .select('id')
    .where('name', '=', 'manager')
    .executeTakeFirstOrThrow();

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const unblockCopy = () => {
    release.resolve();
  };

  onTestFinished(unblockCopy);

  ctx.cloneDisk.mockImplementationOnce(async (source, target) => {
    await copyFile(source, target);

    const signal = diskDeadline.getStore();

    invariant(signal);

    signal.addEventListener('abort', unblockCopy, { once: true });
    entered.resolve();

    try {
      await release.promise;

      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', unblockCopy);
    }
  });

  const capture = toSettledResult(caller.checkpoints.create({ name: 'dev', label: 'clean' }));

  await entered.promise;

  const [running] = await readOperationsOfKind(ctx.db, 'files.capture');

  invariant(running);

  const seen = await toSettledResult(caller.operations.get({ id: running.id }));
  const visible = await caller.operations.list();
  const cancelled = await toSettledResult(caller.operations.cancel({ id: running.id }));

  const wasReleased = peek(release.promise) !== release.promise;

  unblockCopy();

  const outcome = await capture;
  const [ended] = await readOperationsOfKind(ctx.db, 'files.capture');

  expect({
    owner: parseOperationPrincipal(running.principal)?.sub,
    seen,
    listed: visible
      .filter((operation) => operation.id === running.id)
      .map((operation) => operation.id),
    cancelled,
    wasReleased,
    outcome: outcome.status,
    state: ended?.state,
    thawCalls: ctx.freezer.thaw.mock.calls.length,
    keys: readStoredArtifactKeys(ctx.dataDir),
  }).toMatchObject({
    owner: `token:${row.id}`,
    seen: { status: 'fulfilled', value: { id: running.id } },
    listed: [running.id],
    cancelled: { status: 'fulfilled', value: { id: running.id, cancelRequested: true } },
    wasReleased: true,
    outcome: 'rejected',
    state: 'cancelled',
    thawCalls: 1,
    keys: [],
  });
});

test('it returns FREEZE_LOST when the guest disconnects before the freeze reply', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const path = join(ctx.dataDir, 'disconnected.sock');

  const agent = await startStubAgent(path, (socket) => {
    socket.end();
  });

  const dial = dialStubAgent(path);

  ctx.freezer.freeze.mockImplementation(() => sendFreeze(dial, 10_000));

  ctx.freezer.thaw.mockImplementation(async () => {
    await sendThawProof(dial);
  });

  ctx.cloneDisk.mockClear();

  await expect(ctx.client.checkpoints.create({ name: 'dev', label: 'lost' })).rejects.toMatchObject(
    {
      code: 'FREEZE_LOST',
    },
  );

  expect(agent.received).toHaveLength(2);
  expect(ctx.cloneDisk).not.toHaveBeenCalled();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test.each([
  { boundary: 'writing the artifact', statement: 'insert into "artifacts"' },
  { boundary: 'writing the hold', statement: 'insert into "file_holds"' },
  { boundary: 'writing the event', statement: 'insert into "events"' },
  { boundary: 'committing publication', statement: 'commit' },
])('it discards a checkpoint when SQLite runs out of pages at $boundary', async (row) => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const sqlite = ctx.db.sqlite;

  sqlite.run('CREATE TABLE capture_pressure (data BLOB)');

  const pages = z.object({ page_count: z.number() }).parse(sqlite.query('PRAGMA page_count').get());

  sqlite.run(`PRAGMA max_page_count = ${String(pages.page_count + 128)}`);

  const head = await ctx.db.log.readHead();

  const publication = { writing: false, faults: 0 };

  hookSQLiteStatements(sqlite, (statement) => {
    if (statement.startsWith('insert into "artifacts"')) {
      publication.writing = true;
    }

    if (publication.writing && statement.startsWith(row.statement)) {
      publication.faults += 1;

      sqlite.run('INSERT INTO capture_pressure VALUES (zeroblob(4194304))');
    }

    if (statement === 'rollback' || statement === 'commit') {
      publication.writing = false;
    }
  });

  const result = await toSettledResult(
    ctx.client.checkpoints.create({ name: 'dev', label: 'full' }),
  );

  const [work] = await readOperationsOfKind(ctx.db, 'files.capture');
  const logged = await readLoggedEvents(ctx.db, head);

  expect({
    faults: publication.faults,
    result,
    work,
    checkpoints: await ctx.client.checkpoints.list({ name: 'dev' }),
    events: logged.filter((event) => event.ev === 'CheckpointAdded'),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toMatchObject({
    faults: 1,
    result: { status: 'rejected', reason: { code: 'DISK_FULL' } },
    work: { state: 'failed', error: { code: 'DISK_FULL' } },
    checkpoints: [],
    events: [],
    keys: [],
    arrivals: [],
  });
});

test('it discards an interrupted checkpoint copy and never copies it again after restart', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const target = { kind: 'name', name: 'dev' } as const;

  const head = await ctx.db.log.readHead();

  const cut = buildKillPoints(
    (point) => point.kind === 'driver' && point.method === 'copyDisk' && point.moment === 'after',
  );

  ctx.cloneDisk.mockClear();

  ctx.cloneDisk.mockImplementation((source, disk) =>
    cut.wrapCall('copyDisk', () => copyFile(source, disk)),
  );

  cut.arm();

  await Promise.race([cut.stopped, ctx.impd.checkpoints.createCheckpoint(target, 'clean')]);

  invariant(cut.hasStopped(), 'the daemon stopped before the staged copy returned');
  invariant(readStoredArtifactKeys(ctx.dataDir).length === 1, 'the staged copy was on disk');

  await ctx.restartImpd();

  const guest = await readImpById(ctx.db, imp.id);
  const logged = await readLoggedEvents(ctx.db, head);

  expect({
    state: guest?.state,
    copies: ctx.cloneDisk.mock.calls.length,
    checkpoints: await ctx.impd.checkpoints.listCheckpoints(target),
    events: logged.filter((event) => event.ev === 'CheckpointAdded'),
    keys: readStoredArtifactKeys(ctx.dataDir),
    openWork: await readOpenOperations(ctx.db),
  }).toStrictEqual({
    state: 'running',
    copies: 1,
    checkpoints: [],
    events: [],
    keys: [],
    openWork: [],
  });
});

test('it returns FREEZE_LOST through the checkpoint API when the guest thaws during the copy', async () => {
  const ctx = await setupTest({ storage: 'xfs', guest: {} });

  await ctx.createTestImage('base');

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  const head = await ctx.db.log.readHead();

  ctx.cloneDisk.mockImplementationOnce(async (source, target) => {
    await copyFile(source, target);

    ctx.advance(10_001);
  });

  await expect(
    ctx.client.checkpoints.create({ name: 'dev', label: 'expired' }),
  ).rejects.toMatchObject({
    code: 'FREEZE_LOST',
  });

  const [work] = await readOperationsOfKind(ctx.db, 'files.capture');
  const logged = await readLoggedEvents(ctx.db, head);
  const guest = await readImpById(ctx.db, imp.id);

  expect({
    error: work?.error?.code,
    guest: guest?.state,
    listed: await ctx.client.checkpoints.list({ name: 'dev' }),
    events: logged.filter((event) => event.ev === 'CheckpointAdded'),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    error: 'FREEZE_LOST',
    guest: 'running',
    listed: [],
    events: [],
    keys: [],
    arrivals: [],
  });
});

test('it returns DISK_FULL through the checkpoint API when the copy runs out of space', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.cloneDisk.mockRejectedValueOnce(
    Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }),
  );

  await expect(ctx.client.checkpoints.create({ name: 'dev', label: 'full' })).rejects.toMatchObject(
    {
      code: 'DISK_FULL',
    },
  );

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('it thaws and leaves no checkpoint when the clone fails', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const paths = buildImpPaths(ctx.dataDir, imp.id);

  rmSync(paths.disk);

  const seen = ctx.events.length;

  await expect(
    ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, undefined),
  ).rejects.toThrow(/ENOENT/u);

  const rows = await listCheckpoints(ctx.db, imp.id);

  expect(ctx.events.slice(seen)).toStrictEqual([
    'freeze',
    `clone /imps/${imp.id}/disk.ext4`,
    'thaw',
  ]);

  expect(rows).toStrictEqual([]);
  expect(readdirSync(join(ctx.dataDir, 'artifacts'))).toStrictEqual([]);
});

test('it refuses a checkpoint when the thaw after the clone cannot confirm the freeze', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    boundaries: {
      freezer: {
        freeze: () => Promise.resolve(),
        thaw: () => Promise.reject(new Error('the agent closed the connection')),
      },
    },
  });

  await harness.createTestImage('ubuntu');
  await harness.impd.imps.createImp({ name: 'dev' });

  const target = { kind: 'name', name: 'dev' } as const;

  await expect(harness.impd.checkpoints.createCheckpoint(target, 'clean')).rejects.toMatchObject({
    code: 'FREEZE_LOST',
  });

  const listed = await harness.impd.checkpoints.listCheckpoints(target);

  expect(listed).toStrictEqual([]);
});

test('it rejects a label another checkpoint of the imp holds', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');

  await expect(
    ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean'),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'checkpoint', name: 'clean' },
  });
});

test('it rejects a label shaped like a checkpoint id', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await expect(
    ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'cp-abc'),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a label must not start with cp-',
  });
});

test('it restores a running imp: kill, swap the disk, drop the snapshot, boot', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const paths = buildImpPaths(ctx.dataDir, imp.id);

  writeFileSync(paths.disk, 'a=1');

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  writeFileSync(paths.disk, 'a=2');
  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(join(paths.snapshotDir, 'memory'), 'old');

  const restored = await ctx.impd.checkpoints.restoreCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  const record = await readImpByName(ctx.db, 'dev');

  expect(restored.state).toBe('running');
  expect(ctx.fake.stops).toStrictEqual([{ pid: 1001, graceful: false }]);
  expect(readFileSync(paths.disk, 'utf8')).toBe('a=1');
  expect(existsSync(paths.snapshotDir)).toBe(false);
  expect(existsSync(`${paths.disk}.new`)).toBe(false);
  expect(getStubPid(ctx.fake, record ?? { vmId: null })).toBe(1002);
});

test('it restores the checkpoint that the label names, and keeps the files of a newer one', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const disk = buildImpPaths(ctx.dataDir, imp.id).disk;

  writeFileSync(disk, 'a=1');

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'older');

  writeFileSync(disk, 'a=2');

  const newer = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'newer');

  writeFileSync(disk, 'a=3');

  await ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'older');

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const newerDisk = await ctx.openCheckpointDisk(newer.id);

  expect({
    disk: readFileSync(disk, 'utf8'),
    labels: checkpoints.map((checkpoint) => checkpoint.label),
    newer: readFileSync(newerDisk, 'utf8'),
  }).toStrictEqual({
    disk: 'a=1',
    labels: expect.toIncludeSameMembers(['older', 'newer']),
    newer: 'a=2',
  });
});

test('it restores a stopped imp and leaves it stopped', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    undefined,
  );

  const disk = buildImpPaths(ctx.dataDir, imp.id).disk;

  await ctx.impd.imps.stopImp({ kind: 'name', name: 'dev' });

  writeFileSync(disk, 'changed');

  const restored = await ctx.impd.checkpoints.restoreCheckpoint(
    { kind: 'name', name: 'dev' },
    checkpoint.id,
  );

  expect(restored.state).toBe('stopped');
  expect(readFileSync(disk, 'utf8')).toBe('rootfs');
});

test('it boots an imp restored on zfs while the host still holds artifacts it cannot remove', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const gone = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'gone', imageName: image.name, imageArtifactId: image.id }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${gone.id}'`);

  await ctx.storage.createImpDisk(gone.id, { kind: 'empty' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'gone' }, undefined);
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'gone' });

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });
  await ctx.impd.imps.startImp({ kind: 'name', name: 'dev' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  spyOn(ctx.storage, 'removeArtifact').mockImplementation(() => new Promise(() => {}));

  const restored = await ctx.impd.checkpoints.restoreCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  expect(restored).toMatchObject({ id: imp.id, state: 'running' });
});

test('it lets go of the checkpoint a zfs disk came from when another restore replaces the disk', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });

  const first = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  const second = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'two');
  const firstKey = await ctx.readStorageKey(first.id);
  const secondKey = await ctx.readStorageKey(second.id);

  await ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'two');

  await runArtifactRetention(ctx);

  const checkpoints = await ctx.db
    .selectFrom('artifacts')
    .select(['id', 'state'])
    .where('kind', '=', 'checkpoint')
    .execute();

  const disks = [
    await ctx.storage.readPartState(firstKey, 'disk'),
    await ctx.storage.readPartState(secondKey, 'disk'),
  ];

  expect(checkpoints).toStrictEqual([{ id: second.id, state: 'ready' }]);
  expect(disks).toStrictEqual(['missing', 'present']);
});

test('it forks a checkpoint into a new slot with its source’s shape', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const source = await ctx.impd.imps.createImp({
    name: 'dev',
    image: 'base',
    vcpus: 3,
    memoryMib: 1024,
  });

  const sourceDisk = buildImpPaths(ctx.dataDir, source.id).disk;

  writeFileSync(sourceDisk, 'port=1');

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  writeFileSync(sourceDisk, 'port=2');

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'old',
    checkpoint: 'v1',
  });

  expect(forked).toMatchObject({
    imp: { name: 'old', state: 'running', vcpus: 3, memoryMib: 1024, slot: 1 },
    sourceId: source.id,
  });

  expect(readFileSync(buildImpPaths(ctx.dataDir, forked.imp.id).disk, 'utf8')).toBe('port=1');
});

test.each(['fulfilled', 'rejected'] as const)(
  'it forks saved disk bytes with the current service port when the add was %s',
  async (addStatus) => {
    const ctx = await setupTest({ storage: 'xfs' });

    await ctx.createTestImage('base');

    ctx.fake.agent.version = '0.10.0';

    const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

    const vsock = ctx.fake.findVsockPath(source.id);

    invariant(vsock !== null);

    await using stack = new AsyncDisposableStack();

    const agent = await startStubServiceAgent(vsock, { knowsServices: true, stack });

    const sourceDisk = buildImpPaths(ctx.dataDir, source.id).disk;

    await ctx.client.services.add({
      name: source.name,
      service: { name: 'web', argv: ['httpd', '-p', '8080'] },
    });

    await Bun.write(sourceDisk, 'web listens on 8080');
    await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: source.name }, 'v1');
    await ctx.client.services.remove({ name: source.name, service: 'web' });

    if (addStatus === 'rejected') {
      agent.cutNextMutation('before');
    }

    const added = await toSettledResult(
      ctx.client.services.add({
        name: source.name,
        service: { name: 'web', argv: ['httpd', '-p', '9090'] },
        port: 9090,
      }),
    );

    await Bun.write(sourceDisk, 'later live disk');

    const live = await readImpByName(ctx.db, source.name);

    const beforeRequests = agent.requests.length;
    const beforeFreezes = ctx.freezer.freeze.mock.calls.length;

    const fork = await ctx.client.imps.fork({
      source: source.name,
      name: 'old',
      checkpoint: 'v1',
    });

    const copied = await Bun.file(buildImpPaths(ctx.dataDir, fork.id).disk).text();
    const urls = await ctx.client.imps.url({ name: fork.name });
    const current = await readImpByName(ctx.db, source.name);

    expect({
      status: added.status,
      copied,
      port: urls.services?.[0]?.port,
      sourceRequests: agent.requests.slice(beforeRequests).map((request) => request.op),
      sourceFrozen: ctx.freezer.freeze.mock.calls.length !== beforeFreezes,
      sourceChanged: current !== undefined && current.state !== live?.state,
    }).toStrictEqual({
      status: addStatus,
      copied: 'web listens on 8080',
      port: 9090,
      sourceRequests: [],
      sourceFrozen: false,
      sourceChanged: false,
    });
  },
);

test('it forks the live disk, frozen, into a new imp with no checkpoints', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  writeFileSync(buildImpPaths(ctx.dataDir, source.id).disk, 'port=2');

  const seen = ctx.events.length;

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'now',
  });

  const forkCheckpoints = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'now' });

  expect(ctx.events.slice(seen, seen + 3)).toStrictEqual([
    'freeze',
    `clone /imps/${source.id}/disk.ext4`,
    'thaw',
  ]);

  expect(forked).toMatchObject({ imp: { name: 'now', state: 'running', image: 'base', slot: 1 } });
  expect(readFileSync(buildImpPaths(ctx.dataDir, forked.imp.id).disk, 'utf8')).toBe('port=2');
  expect(forkCheckpoints).toStrictEqual([]);
});

test.each([
  { from: 'a checkpoint', target: { checkpoint: 'v1' } },
  { from: 'the live disk', target: {} },
])('it gives a fork of $from the HTTP port of its source', async (row) => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base', httpPort: 3000 });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
    ...row.target,
  });

  expect(forked.imp.httpPort).toBe(3000);
});

test.each([
  ['the live disk', {}],
  ['a checkpoint', { checkpoint: 'before-update' }],
])(
  'it forks %s privately, reports the exposure and leaves the pinned checkpoint on the source',
  async (_kind, from) => {
    const catalog = createTestCatalog();

    const ctx = await setupTest({ storage: 'xfs', ...catalog.options });

    await ctx.createTestImage('base');

    const source = await ctx.impd.imps.createImp({ name: 'observatory' });

    const awakeUntilMs = ctx.now() + 900_000;

    await seedImpExposure(ctx.db, source.id, { auth: 'token', user: null, hash: 'example-hash' });

    const saved = await ctx.client.checkpoints.create({ name: source.id, label: 'before-update' });

    await ctx.client.checkpoints.pin({ name: source.id, checkpoint: saved.id });
    await catalog.add(ctx.impd.tableCore, source.id, 'observing');

    await seedAwakeUntil(ctx.impd.tableCore, source.id, awakeUntilMs);

    await ctx.client.secrets.add({ name: 'catalog', kind: 'npm', value: 'example-catalog-token' });
    await ctx.client.grants.add({ name: source.id, secret: 'catalog' });

    const fork = await ctx.impd.checkpoints.forkImp({
      source: { kind: 'name', name: 'observatory' },
      name: 'observatory-copy',
      ...from,
    });

    const checkpoints = await ctx.client.checkpoints.listDetails({ name: fork.imp.id });
    const sourceCheckpoints = await ctx.client.checkpoints.listDetails({ name: source.id });
    const original = await ctx.client.imps.get({ name: source.id });

    expect({
      public: fork.imp.public,
      left: fork.left,
      checkpoints,
      copyCatalog: await catalog.list(fork.imp.id),
      copyHold: fork.imp.holdUntil,
      sourcePublic: original.public,
      sourceCatalog: await catalog.list(source.id),
      sourceHold: original.holdUntil,
      sourceCheckpoints: sourceCheckpoints.map((checkpoint) => ({
        id: checkpoint.id,
        label: checkpoint.label,
        pinned: checkpoint.pinned,
      })),
    }).toStrictEqual({
      public: undefined,
      left: [{ what: 'exposure', why: 'A fork starts private.' }],
      checkpoints: [],
      copyCatalog: [],
      copyHold: undefined,
      sourcePublic: { auth: 'token' },
      sourceCatalog: ['observing'],
      sourceHold: new Date(awakeUntilMs),
      sourceCheckpoints: [{ id: saved.id, label: 'before-update', pinned: true }],
    });
  },
);

test('it makes the caller the owner of a fork, with its source’s labels', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({
    name: 'dev',
    image: 'base',
    owner: { iss: 'host:h1', sub: 'token:first' },
    labels: { tier: 'web' },
  });

  const caller = { iss: 'host:h1', sub: 'token:second' };

  await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'now',
    owner: caller,
  });

  const imp = await readImpByName(ctx.db, 'now');

  expect(imp).toMatchObject({
    owner: caller,
    project: null,
    labels: { tier: 'web' },
  });
});

test('it gives a fork its source’s image digest after the image row takes a new digest', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'base', digest: 'sha256:base' }),
  );

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await seedImageContent(ctx, image.id, {
    ref: image.ref,
    digest: 'sha256:readded',
    sizeBytes: image.sizeBytes,
  });

  await ctx.impd.checkpoints.forkImp({ source: { kind: 'name', name: 'dev' }, name: 'now' });

  const fork = await readImpByName(ctx.db, 'now');

  expect(fork?.imageDigest).toBe('sha256:base');
});

test('it boots a fork of the live disk with an identity reset and leaves its source as it was', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const sourceBefore = await readImpByName(ctx.db, 'dev');

  const before = ctx.fake.boots.length;

  await ctx.impd.checkpoints.forkImp({ source: { kind: 'name', name: 'dev' }, name: 'now' });

  const sourceAfter = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.boots.slice(before)).toStrictEqual([{ hostname: 'now', isIdentityReset: true }]);
  expect(sourceAfter).toStrictEqual(sourceBefore);
});

test('it boots a fork of a checkpoint with an identity reset and leaves its source as it was', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  const sourceBefore = await readImpByName(ctx.db, 'dev');

  const before = ctx.fake.boots.length;

  await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'old',
    checkpoint: 'v1',
  });

  const sourceAfter = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.boots.slice(before)).toStrictEqual([{ hostname: 'old', isIdentityReset: true }]);
  expect(sourceAfter).toStrictEqual(sourceBefore);
});

test('it keeps a fork’s identity reset pending until a boot reports it done', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.fake.setIdentityReset('failed');

  await ctx.impd.checkpoints.forkImp({ source: { kind: 'name', name: 'dev' }, name: 'now' });

  const fork = await readImpByName(ctx.db, 'now');

  expect(fork?.isIdentityResetPending).toBeTrue();
});

test('it keeps a fork of an imp created with backup off out of backups too', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'chat', image: 'base', isBackedUp: false });

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'chat' },
    name: 'copy',
  });

  const fork = await readImpByName(ctx.db, 'copy');

  expect(forked.imp.backup).toBe(false);
  expect(fork?.isBackedUp).toBe(false);
});

test('it creates no imp when the fork’s checkpoint is unknown', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await expect(
    ctx.impd.checkpoints.forkImp({
      source: { kind: 'name', name: 'dev' },
      name: 'copy',
      checkpoint: 'nope',
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { kind: 'checkpoint', name: 'nope' } });

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy).toBeUndefined();
});

test('it creates no imp when the fork’s source is unknown', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await expect(
    ctx.impd.checkpoints.forkImp({ source: { kind: 'name', name: 'gone' }, name: 'copy' }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'gone' },
  });

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy).toBeUndefined();
});

test('it deletes a checkpoint by its label and keeps the others', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const first = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  const second = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'two');
  const firstKey = await ctx.readStorageKey(first.id);
  const secondKey = await ctx.readStorageKey(second.id);

  const storedBefore = readStoredArtifactKeys(ctx.dataDir);

  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  const remaining = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'dev' });

  expect(storedBefore).toIncludeSameMembers([firstKey, secondKey]);
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([secondKey]);
  expect(remaining).toStrictEqual([second]);
});

test('it leaves an imp usable while the files of its deleted checkpoint are removed', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  const reached = Promise.withResolvers<void>();
  const removal = Promise.withResolvers<void>();

  spyOn(ctx.storage, 'removeArtifact').mockImplementation(() => {
    reached.resolve();

    return removal.promise;
  });

  const removing = ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  await reached.promise;

  const stopped = await ctx.impd.imps.stopImp({ kind: 'name', name: 'dev' });

  const whileRemoving = peek.status(removing);

  removal.resolve();

  await removing;

  expect(stopped).toMatchObject({ name: 'dev', state: 'stopped' });
  expect(whileRemoving).toBe('pending');
});

test('it keeps a checkpoint that a restored zfs disk was cloned from until the imp is destroyed', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'one',
  );

  await ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  const whileAlive = await ctx.db
    .selectFrom('artifacts')
    .select(['id', 'state'])
    .where('id', '=', checkpoint.id)
    .execute();

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const afterDestroy = await ctx.db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect(whileAlive).toStrictEqual([{ id: checkpoint.id, state: 'ready' }]);
  expect(afterDestroy).toStrictEqual([]);
});

test('it removes the files of a checkpoint that an xfs restore copied from', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('it answers NOT_FOUND to a restore from a deleted checkpoint', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  await expect(
    ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'one'),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('it drops the holder and the label of an imp’s checkpoints with the imp', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'one',
  );

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const kept = await ctx.db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  const labels = await ctx.db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect(existsSync(buildImpPaths(ctx.dataDir, imp.id).directory)).toBe(false);
  expect({ kept, labels }).toStrictEqual({ kept: [], labels: [] });
});

test('it rejects a listing of an imp that does not exist', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await expect(
    ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'gone' }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: 'gone' },
  });
});

test('it rejects a restore of an imp still being created', async () => {
  const ctx = await setupTest({ storage: 'xfs' });
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'v1' }));

  await expect(
    ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'v1'),
  ).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('it rejects a fork of the live disk of an imp still being created', async () => {
  const ctx = await setupTest({ storage: 'xfs' });
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await expect(
    ctx.impd.checkpoints.forkImp({ source: { kind: 'name', name: 'dev' }, name: 'copy' }),
  ).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy).toBeUndefined();
});

test('it refuses a missing checkpoint disk before staging and keeps sleeping memory', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const paths = buildImpPaths(ctx.dataDir, imp.id);

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  await ctx.impd.imps.sleepImp({ kind: 'name', name: 'dev' });

  const checkpointDisk = await ctx.openCheckpointDisk(checkpoint.id);

  rmSync(checkpointDisk);

  const restore = ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  await expect(restore).rejects.toMatchObject({ code: 'FILES_MISSING' });

  const record = await readImpByName(ctx.db, 'dev');
  const restores = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(restores).toBeEmpty();
  expect(record?.state).toBe('sleeping');

  const sleptMeta = await readSleepMeta(ctx.db, imp.id);

  expect(sleptMeta).not.toBeNull();
  expect(existsSync(`${paths.disk}.new`)).toBe(false);
});

test('it refuses a missing checkpoint disk before staging and keeps the running guest', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const paths = buildImpPaths(ctx.dataDir, imp.id);

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  writeFileSync(paths.disk, 'changed');

  const checkpointDisk = await ctx.openCheckpointDisk(checkpoint.id);

  rmSync(checkpointDisk);

  await expect(
    ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'v1'),
  ).rejects.toMatchObject({
    code: 'FILES_MISSING',
  });

  const record = await readImpByName(ctx.db, 'dev');

  expect(record).toMatchObject({ state: 'running' });
  expect(getStubPid(ctx.fake, record ?? { vmId: null })).toBe(1001);
  expect(ctx.fake.stops).toStrictEqual([]);
  expect(readFileSync(paths.disk, 'utf8')).toBe('changed');
});

test('it restarts the old disk when the staged copy disappears while the guest stops', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const paths = buildImpPaths(ctx.dataDir, imp.id);

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  writeFileSync(paths.disk, 'changed');
  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(join(paths.snapshotDir, 'memory'), 'old');

  const kill = ctx.fake.hold('stop');
  const restore = ctx.impd.checkpoints.restoreCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  await kill.reached;

  const [open] = await readOpenOperations(ctx.db, { kind: 'imp.restore' });

  invariant(open);
  rmSync(join(ctx.dataDir, 'staging', `op-${open.id}`), { recursive: true });

  kill.release();

  await expect(restore).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  const record = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.stops).toStrictEqual([{ pid: 1001, graceful: false }]);
  expect(record?.state).toBe('running');
  expect(record?.vmId).not.toBeNull();
  expect(existsSync(paths.snapshotDir)).toBe(false);
  expect(readFileSync(paths.disk, 'utf8')).toBe('changed');
});

test.each([
  { state: 'running', capture: 'disk', former: 'absent' },
  { state: 'sleeping', capture: 'disk', former: 'absent' },
  { state: 'stopped', capture: 'disk', former: 'absent' },
  { state: 'running', capture: 'disk', former: 'unaddressed' },
  { state: 'running', capture: 'memory', former: 'absent' },
  { state: 'running', capture: 'memory', former: 'addressed' },
  { state: 'sleeping', capture: 'memory', former: 'unaddressed' },
] as const)(
  'it refuses a live $capture fork from $state while an address is unsettled ($former)',
  async (example) => {
    const ctx = await setupTest({
      storage: 'xfs',
      cgroups: buildStubCpuCgroups().cgroups,
      env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
    });

    await ctx.createTestImage('base');

    ctx.fake.agent.version = '0.22.0';

    const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

    const vsock = ctx.fake.findVsockPath(source.id);

    invariant(vsock !== null);

    await using stack = new AsyncDisposableStack();

    const agent = await startStubServiceAgent(vsock, { knowsServices: true, stack });

    if (example.former !== 'absent') {
      await ctx.client.services.add({
        name: source.name,
        service: { name: 'web', argv: ['httpd', '-p', '8080'] },
        ...(example.former === 'addressed' && { port: 8080 }),
      });
    }

    agent.cutNextMutation('before');

    await expect(
      ctx.client.services.add({
        name: source.name,
        service: { name: 'web', argv: ['httpd', '-p', '9090'] },
        port: 9090,
        replace: example.former !== 'absent',
      }),
    ).rejects.toThrow();

    if (example.state === 'sleeping') {
      await ctx.client.imps.sleep({ name: source.name });
    }

    if (example.state === 'stopped') {
      await ctx.client.imps.stop({ name: source.name });
    }

    const request = {
      source: source.name,
      name: 'forked',
      memory: example.capture === 'memory',
    };

    const requests = agent.requests.length;
    const wakes = ctx.fake.wakes.length;
    const snapshots = ctx.fake.snapshotTypes.length;
    const boots = ctx.fake.boots.length;
    const freezes = ctx.freezer.freeze.mock.calls.length;
    const pause = ctx.fake.holdCall('pause', 'before');
    const forkAttempt = toSettledResult(ctx.client.imps.fork(request));

    try {
      const result = await Promise.race([forkAttempt, pause.reached.then(() => null)]);

      expect(result).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'BUSY',
          message: expect.stringContaining(
            'Use impz start for a stopped source or impz wake for a sleeping source.',
          ),
        },
      });
    } finally {
      pause.release();

      await forkAttempt;
    }

    const original = await ctx.client.imps.get({ name: source.name });
    const imps = await ctx.client.imps.list();
    const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

    expect({
      held,
      state: original.state,
      names: imps.map((imp) => imp.name),
      requests: agent.requests.length - requests,
      wakes: ctx.fake.wakes.length - wakes,
      snapshots: ctx.fake.snapshotTypes.length - snapshots,
      freezes: ctx.freezer.freeze.mock.calls.length - freezes,
      boots: ctx.fake.boots.length - boots,
    }).toStrictEqual({
      held: [],
      state: example.state,
      names: [source.name],
      requests: 0,
      wakes: 0,
      snapshots: 0,
      freezes: 0,
      boots: 0,
    });

    if (example.state === 'stopped') {
      await expect(ctx.client.services.list({ name: source.name })).rejects.toMatchObject({
        code: 'INVALID_STATE',
      });

      await ctx.client.imps.start({ name: source.name });
    }

    if (example.state === 'sleeping') {
      await ctx.client.imps.wake({ name: source.name });
    }

    await ctx.client.services.list({ name: source.name });

    const fork = await ctx.client.imps.fork(request);
    const urls = await ctx.client.imps.url({ name: fork.name });

    expect({
      state: fork.state,
      ports: urls.services?.map((entry) => entry.port),
    }).toStrictEqual({
      state: example.capture === 'memory' ? 'sleeping' : 'running',
      ports: example.former === 'addressed' ? [8080] : [],
    });
  },
);

test('it forks a checkpoint while an address of its source is changing', async () => {
  const ctx = await setupTest({
    storage: 'xfs',
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.22.0';

  const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const vsock = ctx.fake.findVsockPath(source.id);

  invariant(vsock !== null);

  await using stack = new AsyncDisposableStack();

  const agent = await startStubServiceAgent(vsock, { knowsServices: true, stack });

  await ctx.client.checkpoints.create({ name: source.name, label: 'v1' });

  agent.cutNextMutation('before');

  await expect(
    ctx.client.services.add({
      name: source.name,
      service: { name: 'web', argv: ['httpd', '-p', '9090'] },
      port: 9090,
    }),
  ).rejects.toThrow();

  await expect(ctx.client.imps.fork({ source: source.name, name: 'forked' })).rejects.toMatchObject(
    { code: 'BUSY' },
  );

  const fork = await ctx.client.imps.fork({
    source: source.name,
    name: 'forked',
    checkpoint: 'v1',
  });

  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect({ state: fork.state, held }).toStrictEqual({ state: 'running', held: [] });
});

test('it holds service addresses while a memory fork copies its source, and frees them before the fork exists', async () => {
  const ctx = await setupTest({
    storage: 'xfs',
    guest: {},
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.22.0';

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const add = {
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 9090,
  };

  const pause = ctx.fake.holdCall('pause', 'before');

  const fork = ctx.gatedCheckpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
    memory: true,
  });

  await pause.reached;

  await expect(ctx.client.services.add(add)).rejects.toMatchObject({ code: 'BUSY' });

  pause.release();

  await ctx.reached;

  await ctx.client.services.add(add);

  ctx.release();

  await fork;

  const copied = await ctx.client.imps.url({ name: 'copy' });
  const source = await ctx.client.imps.url({ name: 'dev' });

  expect({
    copied: copied.services,
    source: source.services?.map((entry) => entry.port),
  }).toStrictEqual({ copied: [], source: [9090] });
});

test('it holds service addresses while a disk fork copies its source, and frees them before the fork exists', async () => {
  const ctx = await setupTest({
    storage: 'xfs',
    guest: {},
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
  });

  await ctx.createTestImage('base');

  ctx.fake.agent.version = '0.22.0';

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const add = {
    name: 'dev',
    service: { name: 'web', argv: ['httpd'] },
    port: 9090,
  };

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  ctx.cloneDisk.mockImplementationOnce(async (source, target) => {
    reached.resolve();

    await release.promise;
    await copyFile(source, target);
  });

  const fork = ctx.gatedCheckpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  await reached.promise;

  await expect(ctx.client.services.add(add)).rejects.toMatchObject({ code: 'BUSY' });

  release.resolve();

  await ctx.reached;

  await ctx.client.services.add(add);

  ctx.release();

  await fork;

  const copied = await ctx.client.imps.url({ name: 'copy' });
  const source = await ctx.client.imps.url({ name: 'dev' });

  expect({
    copied: copied.services,
    source: source.services?.map((entry) => entry.port),
  }).toStrictEqual({ copied: [], source: [9090] });
});

test('it refuses a fork whose source is destroyed before the fork exists and leaves nothing', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const fork = ctx.gatedCheckpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  await ctx.reached;

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  ctx.release();

  await expect(fork).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'imp dev changed during the fork; the fork was not made',
  });

  const imps = await ctx.impd.imps.listImps();
  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect(imps).toStrictEqual([]);
  expect(held).toStrictEqual([]);
  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([]);
});

test('it refuses a fork whose source is made again under its name before the fork exists', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const fork = ctx.gatedCheckpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  await ctx.reached;

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const remade = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  ctx.release();

  await expect(fork).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'imp dev changed during the fork; the fork was not made',
  });

  const imps = await ctx.impd.imps.listImps();

  expect(imps).toMatchObject([{ id: remade.id, name: 'dev' }]);
  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([remade.id]);
});

test('it refuses a fork whose name is taken during the copy, and lets the copy go', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const fork = ctx.gatedCheckpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  await ctx.reached;

  const taker = await ctx.impd.imps.createImp({ name: 'copy', image: 'base' });

  ctx.release();

  await expect(fork).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'copy' },
  });

  const copy = await readImpByName(ctx.db, 'copy');
  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect(copy?.id).toBe(taker.id);
  expect(held).toStrictEqual([]);
});

test('it answers a taken name before it freezes or copies the source', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.imps.createImp({ name: 'copy', image: 'base' });

  const seen = ctx.events.length;

  const fork = ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  await expect(fork).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'copy' },
  });

  expect(ctx.events.slice(seen)).toStrictEqual([]);
});

test('it answers a missing checkpoint before a taken name', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.imps.createImp({ name: 'copy', image: 'base' });

  const fork = ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
    checkpoint: 'absent',
  });

  await expect(fork).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'checkpoint', name: 'absent' },
  });
});

test('it forks a checkpoint while the source is busy, and the source notices nothing', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  const files = await ctx.openCheckpointDisk(checkpoint.id);
  const before = await readImpById(ctx.db, source.id);

  const release = Promise.withResolvers<void>();
  const seen = ctx.events.length;

  onTestFinished(() => {
    release.resolve();
  });

  const busy = ctx.impd.imps.withImp({ kind: 'name', name: 'dev' }, () => release.promise);

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
    checkpoint: 'v1',
  });

  const after = await readImpById(ctx.db, source.id);

  release.resolve();

  await busy;

  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

  expect(held).toStrictEqual([]);
  expect(forked.imp).toMatchObject({ name: 'copy', state: 'running' });
  expect(after).toStrictEqual(before);
  expect(ctx.events.slice(seen)).toStrictEqual([`clone ${files.slice(ctx.dataDir.length)}`]);
});

test('it refuses a fork of a checkpoint that is removed with its files before the fork exists', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const target = { kind: 'name', name: 'dev' } as const;

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint(target, 'v1');

  const forking = toSettledResult(
    ctx.gatedCheckpoints.forkImp({ source: target, name: 'copy', checkpoint: 'v1' }),
  );

  await ctx.reached;

  await ctx.impd.checkpoints.removeCheckpoint(target, 'v1');

  await runArtifactRetention(ctx);

  ctx.release();

  const refused = await forking;
  const fork = await readImpByName(ctx.db, 'copy');

  expect({ refused, fork }).toStrictEqual({
    refused: {
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'NOT_FOUND',
        data: expect.objectContaining({ kind: 'checkpoint' }),
      }),
    },
    fork: undefined,
  });
});

test('it forks a migrated zfs checkpoint, whose files are a snapshot', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const source = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, source.id, { kind: 'stopped' });

  await ctx.storage.createImpDisk(source.id, { kind: 'empty' });

  await seedLegacyZfsCheckpoint({ run: ctx.zfs.run, root: 'tank/imp' }, source.id, 'cp-stone');

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-stone', impId: source.id, label: 'old', diskBytes: 6 }),
  );

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
    checkpoint: 'old',
  });

  const needed = await readDiskHeldArtifactIds(ctx.db, forked.imp.id);

  expect({ state: forked.imp.state, needed }).toStrictEqual({
    state: 'running',
    needed: ['cp-stone'],
  });
});

test('it keeps no saved files of a fork on xfs, whose disk is a copy of them', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });
  const needed = await readDiskHeldArtifactIds(ctx.db, forked.imp.id);

  expect(held).toStrictEqual([]);
  expect(needed).toStrictEqual([]);
});

test('it keeps the saved files of a fork on zfs until the fork goes, for its disk is a clone of them', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const source = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpFact(ctx.db, source.id, { kind: 'stopped' });

  await ctx.storage.createImpDisk(source.id, { kind: 'empty' });

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });
  const needed = await readDiskHeldArtifactIds(ctx.db, forked.imp.id);

  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'copy' });

  const left = await readDiskHeldArtifactIds(ctx.db, forked.imp.id);

  expect({ held, needed, left }).toStrictEqual({
    held: [],
    needed: [expect.toStartWith('tpl-')],
    left: [],
  });
});

test('it keeps the imp’s id through a restore of a running imp', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'v1');

  const restored = await ctx.impd.checkpoints.restoreCheckpoint(
    { kind: 'name', name: 'dev' },
    'v1',
  );

  const record = await readImpByName(ctx.db, 'dev');

  expect(restored.id).toBe(imp.id);
  expect(record?.id).toBe(imp.id);
});

test('it gives a fork an id of its own, and leaves the source its id', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const source = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'dev' },
    name: 'copy',
  });

  const record = await readImpByName(ctx.db, 'dev');

  expect(forked.imp.id).not.toBe(source.id);
  expect(forked.imp.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
  expect(record?.id).toBe(source.id);
});

test('it refuses the checkpoint one past the count budget and leaves the others', async () => {
  const ctx = await setupTest({ storage: 'xfs', env: { IMP_CHECKPOINT_MAX_COUNT: '2' } });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'two');

  const refused = ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'three');
  const seen = ctx.events.length;

  await expect(refused).rejects.toMatchObject({
    code: 'CHECKPOINT_BUDGET_EXCEEDED',
    data: { budget: 'count', limit: 2, used: 2, requested: 1 },
  });

  expect(ctx.events.slice(seen)).toStrictEqual([]);

  const kept = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'dev' });

  expect(kept).toHaveLength(2);
});

test('it admits one of two concurrent checkpoints at a count budget of one and captures once', async () => {
  const ctx = await setupTest({ storage: 'xfs', env: { IMP_CHECKPOINT_MAX_COUNT: '1' } });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const seen = ctx.events.length;

  const settled = await Promise.allSettled([
    ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one'),
    ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'two'),
  ]);

  const listed = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'dev' });

  expect(settled.map((result) => result.status).toSorted()).toStrictEqual([
    'fulfilled',
    'rejected',
  ]);

  expect(settled).toContainEqual(
    expect.objectContaining({
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'CHECKPOINT_BUDGET_EXCEEDED',
        data: { budget: 'count', limit: 1, used: 1, requested: 1 },
      }),
    }),
  );

  expect(ctx.events.slice(seen).filter((event) => event.startsWith('clone '))).toHaveLength(1);
  expect(listed).toHaveLength(1);
});

test('it refuses the checkpoint whose disk passes the bytes budget before it captures', async () => {
  const ctx = await setupTest({ storage: 'xfs', env: { IMP_CHECKPOINT_MAX_BYTES: '100' } });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  await runSql(ctx.db, 'update imps set disk_bytes = 60 where id = ?', [imp.id]);

  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'one');

  const refused = ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'two');
  const seen = ctx.events.length;

  await expect(refused).rejects.toMatchObject({
    code: 'CHECKPOINT_BUDGET_EXCEEDED',
    data: { budget: 'bytes', limit: 100, used: 60, requested: 60 },
  });

  expect(ctx.events.slice(seen)).toStrictEqual([]);
});

test('it takes any number of checkpoints when both budgets are 0', async () => {
  const ctx = await setupTest({
    storage: 'xfs',
    env: { IMP_CHECKPOINT_MAX_COUNT: '0', IMP_CHECKPOINT_MAX_BYTES: '0' },
  });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  for (const label of ['one', 'two', 'three']) {
    await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, label);
  }

  const listed = await ctx.impd.checkpoints.listCheckpoints({ kind: 'name', name: 'dev' });

  expect(listed).toHaveLength(3);
});

test('it lists a checkpoint as pinned with its digest only after a pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
  );

  const before = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');

  const after = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(before).toStrictEqual([{ ...checkpoint, pinned: false, digest: expect.toBeNil() }]);
  expect(after).toStrictEqual([{ ...checkpoint, pinned: true, digest: expect.toBeNil() }]);
});

test.each([
  { name: 'a scoped caller drops only its own pin', isScoped: true, pinnedAfter: true },
  { name: 'an unscoped caller drops every pin', isScoped: false, pinnedAfter: false },
])('it unpins a checkpoint: $name', async (row) => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:other');

  await ctx.impd.checkpoints.unpinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', {
    subject: 'token:ci',
    isScoped: row.isScoped,
  });

  const details = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([row.pinnedAfter]);
});

test('it leaves a checkpoint unpinned once each scoped caller has dropped its own pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:other');

  await ctx.impd.checkpoints.unpinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', {
    subject: 'token:ci',
    isScoped: true,
  });

  await ctx.impd.checkpoints.unpinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', {
    subject: 'token:other',
    isScoped: true,
  });

  const details = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([false]);
});

test('it keeps a pinned checkpoint of a new key through a destroy and drops it on unpinKept', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const pinned = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'pinned',
  );

  const loose = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'loose');
  const pinnedFiles = await ctx.openCheckpointDisk(pinned.id);
  const looseFiles = await ctx.openCheckpointDisk(loose.id);

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'pinned', 'token:ci');
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const kept = await ctx.impd.checkpoints.listKeptCheckpoints();

  const isPinnedKept = existsSync(pinnedFiles);

  await ctx.impd.checkpoints.unpinKeptCheckpoint(pinned.id);

  const after = await ctx.impd.checkpoints.listKeptCheckpoints();

  expect(kept).toStrictEqual([
    expect.objectContaining({ id: pinned.id, pinned: true, digest: null, originImpId: imp.id }),
  ]);

  expect(isPinnedKept).toBeTrue();
  expect(after).toStrictEqual([]);
  expect(existsSync(pinnedFiles)).toBeFalse();
  expect(existsSync(looseFiles)).toBeFalse();
});

test('it keeps a pinned checkpoint of the legacy layout through a destroy and drops it on unpinKept', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  seedLegacyCheckpointFiles(ctx.storage, imp.id, 'cp-pinned');
  seedLegacyCheckpointFiles(ctx.storage, imp.id, 'cp-loose');

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-pinned', impId: imp.id, label: 'pinned', sizeBytes: 6 }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-loose', impId: imp.id, label: 'loose', sizeBytes: 6 }),
  );

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'pinned', 'token:ci');
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const kept = await ctx.impd.checkpoints.listKeptCheckpoints();
  const pinnedFiles = await ctx.storage.openPart(`${imp.id}/cp-pinned`, 'disk');
  const looseFiles = await ctx.storage.openPart(`${imp.id}/cp-loose`, 'disk');

  const keptBytes = readFileSync(pinnedFiles, 'utf8');

  await ctx.impd.checkpoints.unpinKeptCheckpoint('cp-pinned');

  expect(kept).toStrictEqual([
    expect.objectContaining({ id: 'cp-pinned', pinned: true, originImpId: imp.id }),
  ]);

  expect(keptBytes).toBe('rootfs');
  expect(existsSync(looseFiles)).toBeFalse();
  expect(existsSync(pinnedFiles)).toBeFalse();
});

test('it keeps the files of a pinned legacy checkpoint that its imp let go through a destroy', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  const imp = await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  seedLegacyCheckpointFiles(ctx.storage, imp.id, 'cp-pinned');

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-pinned', impId: imp.id, label: 'pinned', sizeBytes: 6 }),
  );

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'pinned', 'token:ci');
  await ctx.impd.checkpoints.removeCheckpoint({ kind: 'name', name: 'dev' }, 'pinned');
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const kept = await ctx.impd.checkpoints.listKeptCheckpoints();
  const pinnedFiles = await ctx.storage.openPart(`${imp.id}/cp-pinned`, 'disk');

  expect(kept).toStrictEqual([
    expect.objectContaining({ id: 'cp-pinned', pinned: true, originImpId: imp.id }),
  ]);

  expect(readFileSync(pinnedFiles, 'utf8')).toBe('rootfs');
});

test('it keeps the dataset of a pinned checkpoint of a new key through a destroy and drops it on unpinKept', async () => {
  const ctx = await setupTest({ storage: 'zfs' });
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });

  const pinned = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'pinned',
  );

  const loose = await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'loose');
  const pinnedKey = await ctx.readStorageKey(pinned.id);
  const looseKey = await ctx.readStorageKey(loose.id);

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'pinned', 'token:ci');
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const whileKept = ctx.zfs.listDatasets();

  await ctx.impd.checkpoints.unpinKeptCheckpoint(pinned.id);

  const afterUnpin = ctx.zfs.listDatasets();

  expect(whileKept).toContain(`tank/imp/artifacts/${pinnedKey}`);
  expect(afterUnpin).not.toContain(`tank/imp/artifacts/${pinnedKey}`);
  expect(afterUnpin).not.toContain(`tank/imp/artifacts/${looseKey}`);
  expect(afterUnpin.filter((name) => name.startsWith('tank/imp/retired/'))).toStrictEqual([]);
});

test('it refuses to unpin a kept checkpoint that no pin keeps', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await expect(ctx.impd.checkpoints.unpinKeptCheckpoint('cp-none')).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#pinCheckpoint refuses a caller whose token row is gone, and pins nothing', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const pinning = ctx.impd.checkpoints.pinCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    'token:ci',
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(pinning).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const details = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([false]);
});

test('#pinCheckpoint reads the caller first in the transaction that writes the pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.impd.checkpoints.pinCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    'token:ci',
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('file_holds').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#unpinCheckpoint refuses a caller whose token row is gone, and keeps the pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const unpinning = ctx.impd.checkpoints.unpinCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    { subject: 'token:ci', isScoped: false },
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(unpinning).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const details = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(details.map((detail) => detail.pinned)).toStrictEqual([true]);
});

test('#unpinCheckpoint reads the caller first in the transaction that removes the pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');
  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'clean', 'token:ci');

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.impd.checkpoints.unpinCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    { subject: 'token:ci', isScoped: false },
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('file_holds').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeCheckpoint refuses a caller whose guard fails, and keeps the checkpoint', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = ctx.impd.checkpoints.removeCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const details = await ctx.impd.checkpoints.listCheckpointDetails({ kind: 'name', name: 'dev' });

  expect(details.map((detail) => detail.label)).toStrictEqual(['clean']);
});

test('#removeCheckpoint reads the caller first in the transaction that removes the checkpoint', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });
  await ctx.impd.checkpoints.createCheckpoint({ kind: 'name', name: 'dev' }, 'clean');

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.impd.checkpoints.removeCheckpoint(
    { kind: 'name', name: 'dev' },
    'clean',
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('artifact_tags').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#unpinKeptCheckpoint refuses a caller whose guard fails, and keeps the pin', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await Bun.write(join(ctx.dataDir, 'images', 'base', 'rootfs.ext4'), 'rootfs');

  await createImage(ctx.db, buildMockNewImage({ name: 'base', digest: 'sha256:base' }));

  await ctx.impd.imps.createImp({ name: 'dev', image: 'base' });

  const pinned = await ctx.impd.checkpoints.createCheckpoint(
    { kind: 'name', name: 'dev' },
    'pinned',
  );

  await ctx.impd.checkpoints.pinCheckpoint({ kind: 'name', name: 'dev' }, 'pinned', 'token:ci');
  await ctx.impd.imps.destroyImp({ kind: 'name', name: 'dev' });

  const unpinning = ctx.impd.checkpoints.unpinKeptCheckpoint(pinned.id, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  await expect(unpinning).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const kept = await ctx.impd.checkpoints.listKeptCheckpoints();

  expect(kept.map((detail) => detail.id)).toStrictEqual([pinned.id]);
});

test('it forks an imp whose image has gone and keeps its main port', async () => {
  const ctx = await setupTest({ storage: 'xfs' });
  const saved = await ctx.createTestImage('saved');

  await ctx.impd.imps.createImp({
    name: 'opal',
    httpPort: 8462,
    image: {
      kind: 'absent',
      name: 'removed',
      digest: 'sha256:vanished',
      arch: readHostGuestArch(),
    },
    diskFiles: { id: saved.id, diskBytes: 1024 * 1024 },
  });

  const forked = await ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'opal' },
    name: 'agate',
  });

  expect([forked.imp.httpPort, forked.imp.image, forked.left]).toStrictEqual([8462, 'removed', []]);
});

test('it refuses a fork whose retained artifact belongs to another architecture', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';

  await ctx.createTestImage('local');

  const foreign = await ctx.createTestImage('foreign', other);

  await ctx.impd.imps.createImp({
    name: 'source',
    image: 'local',
    imageArtifactId: foreign.id,
    imageDigest: foreign.digest,
    start: false,
  });

  const fork = ctx.impd.checkpoints.forkImp({
    source: { kind: 'name', name: 'source' },
    name: 'copy',
  });

  await expect(fork).rejects.toThrow(`is for ${other}, and this host boots ${host} guests`);

  const copy = await readImpByName(ctx.db, 'copy');

  expect(copy).toBeUndefined();
});

test.each(['xfs', 'zfs'] as const)(
  'it records the settled identity on %s and preserves it only on its own disk',
  async (storage) => {
    const ctx = await setupTest({ storage });

    const target = { kind: 'name', name: 'orchard' } as const;

    if (storage === 'zfs') {
      await seedLegacyZfsImage(
        { run: ctx.zfs.run, dataDir: ctx.dataDir, root: 'tank/imp' },
        'sha256:cedar',
        (directory) => {
          writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

          return Promise.resolve();
        },
      );
    }

    await ctx.createTestImage('cedar');

    const source = await ctx.imps.createImp({
      name: target.name,
      image: 'cedar',
      start: false,
      isIdentityResetPending: true,
    });

    await ctx.impd.checkpoints.createCheckpoint(target, 'inherited');
    await ctx.imps.startImp(target);
    await ctx.impd.checkpoints.createCheckpoint(target, 'own');
    await ctx.impd.checkpoints.restoreCheckpoint(target, 'own');
    await ctx.impd.checkpoints.restoreCheckpoint(target, 'inherited');

    const checkpoints = await listCheckpoints(ctx.db, source.id);
    const restored = await readOperationsOfKind(ctx.db, 'imp.restore');

    expect(checkpoints.find((entry) => entry.label === 'own')?.identity).toStrictEqual({
      origin: source.id,
      wasPending: false,
    });

    expect(checkpoints.find((entry) => entry.label === 'inherited')?.identity).toStrictEqual({
      origin: source.id,
      wasPending: true,
    });

    expect(restored.map((entry) => entry.params)).toMatchObject([
      { needsNewIdentity: false },
      { needsNewIdentity: true },
    ]);

    expect(ctx.fake.boots.map((boot) => boot.isIdentityReset)).toStrictEqual([true, false, true]);
  },
);

test('it uses a migrated checkpoint’s physical key and treats its identity as unknown', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const target = { kind: 'name', name: 'ridge' } as const;

  await ctx.createTestImage('cedar');

  const source = await ctx.imps.createImp({ name: target.name, image: 'cedar' });

  seedLegacyCheckpointFiles(ctx.storage, source.id, 'cp-stone');

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-stone', impId: source.id, label: 'old' }),
  );

  const disk = ctx.storage.resolveImpPaths(source.id).disk;

  writeFileSync(disk, 'changed');

  await ctx.impd.checkpoints.restoreCheckpoint(target, 'old');

  const [work] = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(work?.params).toStrictEqual({
    before: 'running',
    checkpointId: checkpoint.id,
    storageKey: `${source.id}/cp-stone`,
    needsNewIdentity: true,
  });

  expect(ctx.fake.boots.at(-1)?.isIdentityReset).toBeTrue();
  expect(readFileSync(disk, 'utf8')).toBe('rootfs');
});

test('it requests a new identity when an imported checkpoint belongs to this imp but came from another', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  await ctx.createTestImage('cedar');

  const target = { kind: 'name', name: 'ridge' } as const;

  const original = await ctx.imps.createImp({ name: 'copse', image: 'cedar', start: false });
  const copy = await ctx.imps.createImp({ name: target.name, image: 'cedar', start: false });

  await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: copy.id },
    source: { kind: 'imp-disk', impId: original.id },
    holder: `imp:${copy.id}`,
    tag: { scope: { imp: copy.id }, name: 'imported' },
    meta: { diskBytes: 6, identity: { origin: original.id, wasPending: false } },
  });

  await ctx.impd.checkpoints.restoreCheckpoint(target, 'imported');

  const pending = await readImpById(ctx.db, copy.id);

  expect(pending?.isIdentityResetPending).toBeTrue();
});

test('it refuses a restore before queuing when a surviving VM holds the disk', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const target = { kind: 'name', name: 'ridge' } as const;

  await ctx.createTestImage('cedar');
  await ctx.imps.createImp({ name: target.name, image: 'cedar' });
  await ctx.impd.checkpoints.createCheckpoint(target, 'older');

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.imps.stopImp(target, true)).rejects.toThrow();

  await expect(
    ctx.client.checkpoints.create({ name: target.name, label: 'unsafe' }),
  ).rejects.toMatchObject({ code: 'VM_ALIVE' });

  const kept = await ctx.impd.checkpoints.listCheckpoints(target);

  expect(kept.map((checkpoint) => checkpoint.label)).toStrictEqual(['older']);

  await expect(ctx.impd.checkpoints.restoreCheckpoint(target, 'older')).rejects.toMatchObject({
    code: 'VM_ALIVE',
  });

  const work = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(work).toBeEmpty();
});

test('it refuses a directory where the disk should be before queuing a restore', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const target = { kind: 'name', name: 'ridge' } as const;

  await ctx.createTestImage('cedar');
  await ctx.imps.createImp({ name: target.name, image: 'cedar' });

  const saved = await ctx.impd.checkpoints.createCheckpoint(target, 'before');
  const disk = await ctx.openCheckpointDisk(saved.id);

  rmSync(disk);
  mkdirSync(disk);

  await expect(ctx.impd.checkpoints.restoreCheckpoint(target, 'before')).rejects.toMatchObject({
    code: 'FILES_MISSING',
  });

  const work = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(work).toBeEmpty();
});

test('it distinguishes an unreadable checkpoint from a missing disk without queuing work', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const target = { kind: 'name', name: 'ridge' } as const;

  await ctx.createTestImage('cedar');
  await ctx.imps.createImp({ name: target.name, image: 'cedar' });

  const checkpoint = await ctx.impd.checkpoints.createCheckpoint(target, 'older');
  const disk = await ctx.openCheckpointDisk(checkpoint.id);

  rmSync(disk);
  symlinkSync(disk, disk);

  await expect(ctx.impd.checkpoints.restoreCheckpoint(target, 'older')).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  const work = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(work).toBeEmpty();
});

test('it leaves a caller’s restore under its own turn when the request disconnects', async () => {
  const ctx = await setupTest({ storage: 'xfs' });

  const controller = new AbortController();

  const caller = buildMockPrincipal({ revokedBy: [] });
  const target = { kind: 'name', name: 'ridge', caller, signal: controller.signal } as const;

  await ctx.createTestImage('cedar');
  await ctx.imps.createImp({ name: target.name, image: 'cedar' });
  await ctx.impd.checkpoints.createCheckpoint(target, 'older');

  const stop = ctx.fake.hold('stop');

  onTestFinished(stop.release);

  const result = ctx.impd.checkpoints.restoreCheckpoint(target, 'older');

  await stop.reached;

  controller.abort();
  stop.release();

  const imp = await result;
  const [work] = await readOperationsOfKind(ctx.db, 'imp.restore');

  expect(work?.principal).toBe(JSON.stringify([caller.id.iss, caller.id.sub]));
  expect(work?.state).toBe('succeeded');
  expect(imp.state).toBe('running');
});
