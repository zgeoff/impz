import { Database } from 'bun:sqlite';
import { expect, mock, onTestFinished, spyOn, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUILD_CONTEXT_PATH, BuildContextUploadSchema } from '@impz/api';
import { createImpClient, waitForOperation } from '@impz/client';
import {
  defineOperation,
  queueOperation,
  readEventsAfter,
  readOperation,
  readOperationsOfKind,
} from '@impz/durable';
import { buildStubRepeat } from '@impz/mcp/test-utils/build-stub-repeat';
import { createStreamRunner, runCommand, runStreamed } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { readNoTailscale } from '@impz/testing/stand-in/network/read-no-tailscale';
import { buildStubTickerTimer } from '@impz/testing/stand-in/platform/build-stub-ticker-timer';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { loadConfig } from '../config';
import { readTaggedArtifact } from '../core/files/artifacts/read-tagged-artifact';
import { runPartHashes } from '../core/files/artifacts/run-part-hashes';
import { buildSleepTag } from '../core/files/build-sleep-tag';
import { WAKE_KIND, WakeParamsSchema } from '../core/life/load/wake-params';
import { SLEEP_KIND } from '../core/life/sleep/sleep-params';
import { signPeerAnswer } from '../features/moves/peers/sign-peer-answer';
import {
  ARTIFACT_FETCH_KIND,
  ARTIFACT_PUBLISH_KIND,
  INDEX_MEDIA_TYPE,
} from '../features/moves/sets/constants';
import { createArtifactSets } from '../features/moves/sets/create-artifact-sets';
import { readServiceToken } from '../features/sign-in/test-utils/read-service-token';
import { seedServiceFiles } from '../features/sign-in/test-utils/seed-service-files';
import { pickGuestNic } from '../host-net/leases/pick-guest-nic';
import { DEFAULT_BUILD_IMAGE } from '../imps/docker-contract/default-build-image';
import { readHostGuestArch } from '../platform/arch/read-host-guest-arch';
import { createImp, listImps, readImpByName } from '../platform/db/list-imps';
import type { DirectImpDatabase, ImpDatabase } from '../platform/db/open-database';
import { writeMoveTicket } from '../platform/db/read-move-ticket';
import { CORE_MIGRATIONS, runMigrations } from '../platform/db/run-migrations';
import { ImpdError } from '../platform/errors/impd-error';
import { runChecked } from '../platform/process/run-checked';
import { listApiCalls } from '../services/access/storage/list-api-calls';
import { createImage } from '../services/images/storage/create-image';
import { buildMockMoveTicketRow } from '../test-utils/imp-ops/build-mock-move-ticket-row';
import { createStubPeerHost } from '../test-utils/imp-ops/create-stub-peer-host';
import { buildMockNewImage } from '../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../test-utils/imps/build-mock-new-imp';
import { createFilesTar } from '../test-utils/imps/create-files-tar';
import { createStubOciFetch } from '../test-utils/imps/create-stub-oci-fetch';
import { getStubPid } from '../test-utils/imps/get-stub-pid';
import { readAttachedNics } from '../test-utils/imps/read-attached-nics';
import { readBrokenInvariants } from '../test-utils/imps/read-broken-invariants';
import { startBuilderImpd } from '../test-utils/imps/start-builder-impd';
import { waitForOutcome } from '../test-utils/imps/wait-for-outcome';
import { buildMockDnsQuery } from '../test-utils/network/build-mock-dns-query';
import { startStubBrokerGuestSocket } from '../test-utils/network/start-stub-broker-guest-socket';
import { buildKillPoints } from '../test-utils/platform/build-kill-points';
import { buildOperationKiller } from '../test-utils/platform/build-operation-killer';
import { buildQueryGate } from '../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createUnmigratedDatabase } from '../test-utils/platform/create-unmigrated-database';
import { dropEmptyLegacyTable } from '../test-utils/platform/drop-empty-legacy-table';
import { runSql } from '../test-utils/platform/run-sql';
import { seedFutureMigration } from '../test-utils/platform/seed-future-migration';
import { seedHotMigrationJournal } from '../test-utils/platform/seed-hot-migration-journal';
import { seedImpClaim } from '../test-utils/platform/seed-imp-claim';
import { seedImpFact } from '../test-utils/platform/seed-imp-fact';
import { seedOperationParams } from '../test-utils/platform/seed-operation-params';
import { buildStubCpuCgroups } from '../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubHostResources } from '../test-utils/vm/build-stub-host-resources';
import { buildStubZfs } from '../test-utils/vm/build-stub-zfs';
import { readArtifactHolders } from '../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../test-utils/vm/read-artifacts';
import { readSleepMeta } from '../test-utils/vm/read-sleep-meta';
import { seedLegacyTemplateFolder } from '../test-utils/vm/seed-legacy-template-folder';
import { seedLegacyZfsImage } from '../test-utils/vm/seed-legacy-zfs-image';
import type { CpuCgroups } from '../vm/backends/firecracker/cpu-cgroups';
import { readGroupRecord } from '../vm/backends/firecracker/group-record';
import {
  BACKUP_TREE,
  buildArtifactsDir,
  buildImagePaths,
  buildImageTarsDir,
  buildImpPaths,
  buildSystemDrivePath,
  buildSystemDrivesDir,
} from '../vm/storage/build-imp-paths';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../vm/storage/storage-backend';
import { buildImpVmPaths } from '../vm/storage/vm-paths';
import { createZfsBackend } from '../vm/storage/zfs/zfs-backend';
import { createImpd } from './create-impd';
import type { Impd } from './create-impd';
import type { ImpdBoundaries } from './impd-deps';
import { IMPD_STARTUP_STEPS } from './impd-startup-steps';
import { openHostDatabase } from './open-host-database';
import { REGISTERED_MIGRATIONS } from './registered-migrations';

interface SetupOptions {
  readonly openDatabase?: (now: () => number) => Promise<DirectImpDatabase>;
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly cgroups?: CpuCgroups;
  readonly boundaries?: Pick<
    ImpdBoundaries,
    | 'onStartupStep'
    | 'shutdown'
    | 'claimOwners'
    | 'keepaliveMs'
    | 'keepaliveRepeat'
    | 'readMke2fsTarFailure'
    | 'host'
    | 'images'
    | 'moves'
  >;
  readonly wrapDatabase?: (db: ImpDatabase) => ImpDatabase;
  readonly createStorage?: (dataDir: string) => StorageBackend;
  readonly frozenClockMs?: number;
}

function setupTest(options: SetupOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, {
    env: readImpEnv(),
    frozenClockMs: Date.UTC(2026, 0, 1),
    ...options,
  });
}

test('it makes the ID once, and reads it back after a restart', async () => {
  const ctx = await setupTest();
  const first = await ctx.client.hosts.readKey();

  await ctx.restartImpd();

  await expect(ctx.client.hosts.readKey()).resolves.toStrictEqual(first);
});

test.each([
  {
    kind: 'malformed file',
    prepare: (path: string) => writeFile(path, 'FEDCBA9876543210fedcba9876543210\n'),
  },
  { kind: 'directory', prepare: (path: string) => mkdir(path) },
])(
  'it stops startup for a bad host ID in a $kind before opening the database and names the file',
  async (fixture) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'impd-invalid-id-'));

    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

    const path = join(dataDir, 'tailnet-names', 'host-id');

    await mkdir(dirname(path));

    await fixture.prepare(path);

    const starting = createImpd(loadConfig({ IMP_DATA_DIR: dataDir, IMP_KSM: '0' }), {
      fetch,
      runCommand,
      runStreamed,
      createStreamRunner,
      spawn: Bun.spawn,
      spawnSync: Bun.spawnSync,
      clock: createFakeClock(),
      operationIds: buildTimeSortedIds(),
      openDatabase: () => Promise.reject(new Error('startup reached the database')),
      readMke2fsTarFailure: () => Promise.resolve(null),
      systemFiles: {
        arch: 'x86_64',
        kernelPath: join(dataDir, 'system', 'vmlinux'),
        systemDrivePath: join(dataDir, 'system', 'rootfs.ext4'),
        info: {
          guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
          systemDrive: { sha256: 'b'.repeat(64) },
        },
      },
    });

    await expect(starting).rejects.toThrow(path);

    expect(existsSync(join(dataDir, 'identity', 'host-key.pem'))).toBeFalse();
  },
);

test.each([
  {
    source: 'a checkpointed database',
    snapshot: ['.'],
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await seedFutureMigration(db);

      await db.destroy();

      await copyFile(source, path);
    },
  },
  {
    source: 'the WAL of a symlinked database',
    snapshot: ['.'],
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await seedFutureMigration(db);

      const target = join(dirname(path), 'target.sqlite');

      await copyFile(source, target);
      await copyFile(`${source}-wal`, `${target}-wal`);
      await copyFile(`${source}-shm`, `${target}-shm`);
      await symlink(target, path);
      await writeFile(`${path}-journal`, '');

      updateEnv('TMPDIR', '/dev/null');
    },
  },
  {
    source: 'a database recovered from a hot rollback journal',
    snapshot: ['.'],
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await seedFutureMigration(db);

      await db.destroy();

      await copyFile(source, path);

      seedHotMigrationJournal(path, 'delete');
    },
  },
  {
    source: 'the database opened after the KSM check',
    snapshot: ['image-tars', 'db-copies'],
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await db.destroy();

      await copyFile(source, path);

      return async () => {
        const changed = createUnmigratedDatabase(path);

        try {
          await seedFutureMigration(changed);
        } finally {
          await changed.destroy();
        }
      };
    },
  },
])('it preserves stored files when $source contains a newer migration', async (fixture) => {
  const directory = await mkdtemp(join(tmpdir(), 'impd-newer-schema-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const dataDir = join(directory, 'data');
  const dbPath = join(dataDir, 'db', 'imp.sqlite');
  const source = join(directory, 'imp.sqlite');
  const db = createUnmigratedDatabase(source);
  const digest = `sha256:${'a'.repeat(64)}`;

  await runMigrations(db, REGISTERED_MIGRATIONS);
  await createImage(db, buildMockNewImage({ digest, name: 'existing' }));

  db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');

  await mkdir(dirname(dbPath), { recursive: true });

  const changeAfterPreflight = await fixture.prepare(db, source, dbPath);

  await db.destroy();

  const imageTars = buildImageTarsDir(dataDir);
  const image = buildImagePaths(dataDir, digest);
  const databaseCopies = join(dataDir, 'db-copies');
  const stagedTar = join(imageTars, 'interrupted.tar');

  await mkdir(imageTars);
  await mkdir(image.directory, { recursive: true });
  await mkdir(databaseCopies);
  await writeFile(image.rootfs, 'existing image filesystem');
  await writeFile(stagedTar, '01234567890123456789012345678901');
  await writeFile(join(databaseCopies, 'interrupted.sqlite.partial'), 'unfinished copy');
  await writeFile(join(databaseCopies, 'finished.sqlite'), 'finished copy');

  const readTree = () =>
    fixture.snapshot
      .flatMap((root) => readdirSync(join(dataDir, root), { recursive: true, withFileTypes: true }))
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);

        return { path, bytes: entry.isDirectory() ? null : readFileSync(path) };
      })
      .toSorted((first, second) => first.path.localeCompare(second.path));

  const before = readTree();

  const starting = createImpd(loadConfig({ IMP_DATA_DIR: dataDir, IMP_KSM: '1' }), {
    fetch,
    runCommand,
    runStreamed,
    createStreamRunner,
    spawn: Bun.spawn,
    spawnSync: Bun.spawnSync,
    clock: createFakeClock(),
    operationIds: buildTimeSortedIds(),
    openDatabase: openDatabaseFile,
    openHostDatabase,
    host: {
      ...buildStubHostResources(),
      ksm: {
        readProfitMib: () => Promise.resolve(0),
        checkGuestMerge: () => Promise.resolve(null),
        readHostStats: async () => {
          await changeAfterPreflight?.();

          return { running: true, sharedMib: 0, profitMib: 0, zeroMib: 0 };
        },
      },
    },
    readMke2fsTarFailure: () => Promise.resolve(null),
    systemFiles: {
      arch: 'x86_64',
      kernelPath: join(dataDir, 'system', 'vmlinux'),
      systemDrivePath: join(dataDir, 'system', 'rootfs.ext4'),
      info: {
        guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
        systemDrive: { sha256: 'b'.repeat(64) },
      },
    },
  });

  const last = Object.keys(REGISTERED_MIGRATIONS).toSorted().at(-1) ?? '';

  await expect(starting).rejects.toThrow(
    `999_from_a_newer_impd, newer than this impd's last, ${last}:`,
  );

  expect(existsSync(stagedTar)).toBeTrue();
  expect(readTree()).toStrictEqual(before);
});

test('it gives a daemon started from a database copy an ID of its own', async () => {
  const ctx = await setupTest();
  const original = await ctx.client.hosts.readKey();

  const bytes = ctx.db.sqlite.serialize();

  const copy = await setupTest({
    openDatabase: (now) => openHostDatabase(Database.deserialize(bytes), now),
  });

  const answer = await copy.client.hosts.readKey();

  expect(answer.issuer).not.toBe(original.issuer);
  expect(answer.key.kid).toBe(answer.issuer);
});

test('it creates a running imp through the API it serves', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const created = await createReadyImp(ctx.client, { name: 'dev' });

  expect(created).toMatchObject({ name: 'dev', state: 'running' });
});

test('it adopts a running VM through the new runner when it boots again', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  const [before] = await listImps(ctx.db);

  invariant(typeof before?.vmId === 'string');

  await ctx.restartImpd();

  const slept = await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  expect(slept.state).toBe('sleeping');
  expect(ctx.fake.boots).toHaveLength(1);
  expect(ctx.fake.stops).toStrictEqual([]);
  expect(ctx.fake.alive.has(getStubPid(ctx.fake, before))).toBeFalse();
});

test('it says CPU limits are kept on a host without a cpu controller', async () => {
  const ctx = await setupTest({ cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups });

  expect(ctx.logs).toContain(
    'INFO impd.cgroup no cpu controller under /sys/fs/cgroup/imps; CPU limits are kept, not applied',
  );
});

test('it says no jailed VM can start on a jailed host without a cpu controller', async () => {
  updateEnv('IMP_JAILER', 'true');

  const ctx = await setupTest({ cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups });

  expect(ctx.logs).toContain(
    'INFO impd.cgroup no cpu controller under /sys/fs/cgroup/imps; no jailed VM can start (IMP_JAILER=false runs them unjailed, with no limits)',
  );
});

test('it refuses to start when mke2fs cannot read a tar', async () => {
  await expect(
    setupTest({
      boundaries: {
        readMke2fsTarFailure: () =>
          Promise.resolve('mke2fs -d cannot read a tar: you need libarchive'),
      },
    }),
  ).rejects.toThrow('mke2fs -d cannot read a tar: you need libarchive');
});

test("it reports the host's kernel and CPU from the readers it was given", async () => {
  const ctx = await setupTest({
    boundaries: {
      host: {
        readKernel: () => '6.12.9-arm64',
        readCpuInfo: () => 'model name\t: Ampere Altra\nflags\t\t: fp asimd hypervisor\n',
      },
    },
  });

  const info = await ctx.client.system.info();

  expect(info.host).toMatchObject({
    kernel: '6.12.9-arm64',
    cpuModel: 'Ampere Altra',
    isNested: true,
  });
});

test('it warns at start of each config warning', async () => {
  updateEnv('IMP_DNS_API_TOKEN_FILE', '/run/imp/dns-token');

  const ctx = await setupTest();

  expect(ctx.logs).toContain(
    'WARNING impd.https IMP_DNS_API_TOKEN_FILE is set without IMP_DOMAIN; HTTPS is off and the file is unused',
  );
});

test('it says at start that ksmd does not run when IMP_KSM is on', async () => {
  updateEnv('IMP_KSM', '1');

  const ctx = await setupTest({
    boundaries: {
      host: {
        ksm: {
          readProfitMib: () => Promise.resolve(0),
          checkGuestMerge: () => Promise.resolve(null),
          readHostStats: () => ({ running: false, sharedMib: 0, profitMib: 0, zeroMib: 0 }),
        },
      },
    },
  });

  expect(ctx.logs).toContain(
    'INFO impd.memory IMP_KSM is on, but ksmd does not run (/sys/kernel/mm/ksm/run is 0)',
  );
});

test('it warns at start that no image has the default image name', async () => {
  const ctx = await setupTest();

  expect(ctx.logs).toContain(
    'WARNING impd.image no image named base (IMP_DEFAULT_IMAGE); impz create uses ubuntu until `impz images add <ref> --name base` adds it',
  );
});

test('it does not warn at start when the default image name is an alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('base', 'base-1');

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  expect(lines.filter((line) => line.includes('no image named'))).toStrictEqual([]);
});

test('it removes a boot template of another host when it boots', async () => {
  updateEnv('IMP_BOOT_TEMPLATES', 'true');
  updateEnv('IMP_GUEST_NETNS', 'true');

  const ctx = await setupTest();

  // a whole template folder of an older impd, named by a key that this host does not make
  const folder = join(ctx.dataDir, 'templates', 'ab'.repeat(32));

  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'vmstate'), 'vmstate');
  await writeFile(join(folder, 'mem'), 'mem');

  await writeFile(
    join(folder, 'meta.json'),
    JSON.stringify({
      buildId: 'build-1',
      vcpus: 1,
      memoryMib: 256,
      hugePages: 'None',
      systemDrivePath: '/data/system/drives/old.squashfs',
    }),
  );

  const lines = captureImpdLogs();

  await ctx.restartImpd();

  expect(lines).toContain(
    'INFO impd.boot removed boot template abababababab: this host boots something else',
  );
});

test('it removes a boot template folder with no whole meta.json when it boots', async () => {
  updateEnv('IMP_BOOT_TEMPLATES', 'true');
  updateEnv('IMP_GUEST_NETNS', 'true');

  const ctx = await setupTest();

  const folder = join(ctx.dataDir, 'templates', 'cd'.repeat(32));

  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'mem'), 'mem');

  await ctx.restartImpd();

  expect(existsSync(folder)).toBeFalse();
});

test('it restores an imp from the template folder of an older impd after it boots', async () => {
  updateEnv('IMP_BOOT_TEMPLATES', 'true');
  updateEnv('IMP_GUEST_NETNS', 'true');

  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  const built = await ctx.imps.bootTemplates?.buildTemplate({ vcpus: 1, memoryMib: 256 });

  invariant(built);

  const folder = await seedLegacyTemplateFolder(ctx, built.key);

  await ctx.restartImpd();

  await createReadyImp(ctx.client, { name: 'second', vcpus: 1, memoryMib: 256 });

  expect(ctx.fake.restores).toStrictEqual([
    { hostname: 'second', isIdentityReset: false, memFile: join(folder, 'mem') },
  ]);
});

test('it warns when it boots with a boot template whose files it cannot open', async () => {
  updateEnv('IMP_BOOT_TEMPLATES', 'true');
  updateEnv('IMP_GUEST_NETNS', 'true');

  const storageState = { isBroken: false };

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      });

      return {
        ...storage,
        openPart: (key, part) =>
          storageState.isBroken
            ? Promise.reject(new Error('the pool is suspended'))
            : storage.openPart(key, part),
      };
    },
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'first', vcpus: 1, memoryMib: 256 });

  await ctx.imps.bootTemplates?.buildTemplate({ vcpus: 1, memoryMib: 256 });

  storageState.isBroken = true;

  await ctx.restartImpd();

  await waitFor(() => {
    expect(ctx.logs).toContain(
      'WARNING impd.background lock the kept boot templates failed: the pool is suspended',
    );
  });
});

test('it drops the holder of an operation that is not running when it boots, and keeps the other holders', async () => {
  const ctx = await setupTest();

  const tarPath = join(ctx.dataDir, 'root.tar');
  const treeDir = join(ctx.dataDir, 'root-tree');

  await mkdir(treeDir, { recursive: true });
  await writeFile(join(treeDir, 'hello'), 'hi');
  await runChecked(['tar', '-cf', tarPath, '-C', treeDir, '.'], {}, runCommand);

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'tar', path: tarPath },
    holder: 'pin:owner',
  });

  invariant(created.kind === 'created');

  const artifact = created.artifact;

  await ctx.artifacts.holdArtifact(artifact.id, { holder: 'operation:ended' });
  await ctx.restartImpd();

  const holders = await readArtifactHolders(ctx.db, artifact.id);

  expect(holders).toStrictEqual(['pin:owner']);
});

test('it removes the row and the files of an unheld artifact once the retention interval passes', async () => {
  const ctx = await setupTest();

  const tarPath = join(ctx.dataDir, 'root.tar');
  const treeDir = join(ctx.dataDir, 'root-tree');

  await mkdir(treeDir, { recursive: true });
  await writeFile(join(treeDir, 'hello'), 'hi');
  await runChecked(['tar', '-cf', tarPath, '-C', treeDir, '.'], {}, runCommand);

  const created = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'tar', path: tarPath },
  });

  invariant(created.kind === 'created');

  const storedBefore = readdirSync(buildArtifactsDir(ctx.dataDir));

  ctx.advance(30_001);

  await waitFor(async () => {
    const rows = await readArtifacts(ctx.db);

    expect(rows).toStrictEqual([]);
  });

  expect({ storedBefore, storedAfter: readdirSync(buildArtifactsDir(ctx.dataDir)) }).toStrictEqual({
    storedBefore: [created.artifact.storageKey],
    storedAfter: [],
  });
});

test('it removes the staging of a fetch and of a create that left no operation, and leaves the files at an ID', async () => {
  const ctx = await setupTest();

  const keys = [
    'fetch-0197a2b4-c6d8-7e9f-8a1b-2c3d4e5f6071-img-one',
    'new-0197a2b4-c6d8-7e9f-8a1b-2c3d4e5f6072',
    'img-two',
  ];

  for (const key of keys) {
    await ctx.storage.writeArtifactTree(key, (directory) => {
      writeFileSync(join(directory, 'disk.ext4'), 'bytes');

      return Promise.resolve();
    });
  }

  await ctx.restartImpd();

  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual(['img-two']);
});

test('it removes interrupted image tars and partial database copies at startup and keeps finished copies', async () => {
  const ctx = await setupTest();

  const directory = join(ctx.dataDir, 'db-copies');
  const imageTars = buildImageTarsDir(ctx.dataDir);

  await mkdir(directory, { recursive: true });
  await mkdir(imageTars, { recursive: true });
  await writeFile(join(imageTars, 'interrupted.tar'), 'unfinished tar');

  for (const name of ['backup.sqlite', 'backup.sqlite.partial', 'backup.sqlite.partial-wal']) {
    await writeFile(join(directory, name), 'bytes');
  }

  await ctx.restartImpd();

  expect(existsSync(imageTars)).toBeFalse();
  expect(readdirSync(directory)).toStrictEqual(['backup.sqlite']);
});

test('it leaves no process exit listener behind once it stops', async () => {
  const exitListeners = process.listenerCount('beforeExit');

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  await startTestImpd(stack);

  await stack.disposeAsync();

  expect(process.listenerCount('beforeExit')).toBe(exitListeners);
});

test('it writes a failed default image seed to the log it is given', async () => {
  const ociFetchDir = await mkdtemp(join(tmpdir(), 'create-impd-oci-fetch-'));

  onTestFinished(() => rm(ociFetchDir, { recursive: true, force: true }));

  const ociFetch = createStubOciFetch({
    directory: ociFetchDir,
    images: [
      {
        ref: DEFAULT_BUILD_IMAGE,
        digest: `sha256:${'c'.repeat(64)}`,
        fetch: { stderr: 'oci-fetch: fetch ghcr.io/zgeoff/imp-base: UNAUTHORIZED' },
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const ctx = await setupTest({ boundaries: { images: { seedRef: 'seed.test/ubuntu:24.04' } } });

  await ctx.impd.ready;

  expect(ctx.logs).toContainEqual(
    expect.toStartWith('ERROR impd.image could not add the default image: '),
  );
});

test('it keeps an unregistered claim through startup and logs its owner', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const held = await createReadyImp(ctx.client, { name: 'dev' });

  const bytes = ctx.db.sqlite.serialize();

  const db = await openHostDatabase(Database.deserialize(bytes), Date.now);

  onTestFinished(() => db.destroy());

  await seedImpClaim({ db }, held.id, 'fixture');

  const claimed = db.sqlite.serialize();
  const steps: string[] = [];

  const restarted = await setupTest({
    openDatabase: (now) => openHostDatabase(Database.deserialize(claimed), now),
    boundaries: {
      onStartupStep: (step) => {
        steps.push(step);
      },
    },
  });

  expect(steps).toStrictEqual([
    'build',
    'check-list',
    'disks',
    'beforeImps',
    'networks',
    'cut-work',
    'match',
    'long-work',
    'claims',
    'afterImps',
    'open',
  ]);

  expect(restarted.logs).toContainEqual(
    expect.stringContaining('has no recovery registered for fixture'),
  );
});

test('it shows a moved source in its move status alone, and lets no call start or remove it', async () => {
  const ctx = await setupTest();

  const client = ctx.client;

  const source = await createImp(ctx.db, buildMockNewImp({ name: 'dev', moveState: 'moved' }));

  const id = source.id;

  const read = await client.tokens.create({ name: 'reader', scope: 'read', imps: ['dev'] });
  const other = await client.tokens.create({ name: 'other', scope: 'manage', imps: ['elsewhere'] });
  const own = await client.tokens.create({ name: 'operator', scope: 'manage', imps: ['dev'] });

  const reader = ctx.buildClient(read.secret);
  const stranger = ctx.buildClient(other.secret);
  const operator = ctx.buildClient(own.secret);
  const target = { name: 'dev' };
  const missing = { code: 'NOT_FOUND', data: { kind: 'imp', name: 'dev' } };

  await expect(client.imps.list()).resolves.toStrictEqual([]);
  await expect(client.imps.get(target)).rejects.toMatchObject(missing);

  await expect(reader.imps.get({ name: id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: id },
  });

  await expect(operator.imps.start({ name: id })).rejects.toMatchObject({
    code: 'MOVING',
    data: { retryAfterS: 30 },
  });

  await expect(operator.imps.remove({ name: id })).rejects.toMatchObject({
    code: 'MOVING',
    data: { retryAfterS: 30 },
  });

  await expect(client.exec.ticket(target)).rejects.toMatchObject(missing);
  await expect(client.imps.policy(target)).rejects.toMatchObject(missing);
  await expect(reader.moves.status({ name: id })).resolves.toStrictEqual({ state: 'moved' });
  await expect(reader.moves.abort(target)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(stranger.moves.status(target)).rejects.toMatchObject(missing);
  await expect(stranger.moves.abort(target)).rejects.toMatchObject(missing);
});

test('it recovers a claim after matching the running VM and before afterImps', async () => {
  const calls: unknown[] = [];

  const ctx = await setupTest({
    boundaries: {
      onStartupStep: (step) => {
        calls.push(step);
      },
      claimOwners: [
        {
          feature: 'fixture',
          recover: (imp, key) => {
            calls.push({ id: imp.id, state: imp.state, vmID: imp.vmID, key });

            return Promise.resolve();
          },
        },
      ],
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await seedImpClaim(ctx, imp.id, 'fixture');

  calls.length = 0;

  await ctx.restartImpd();

  expect(calls).toStrictEqual([
    'build',
    'check-list',
    'disks',
    'beforeImps',
    'networks',
    'cut-work',
    'match',
    'long-work',
    'claims',
    { id: imp.id, state: 'running', vmID: expect.any(String), key: 'leaving/t1' },
    'afterImps',
    'open',
  ]);
});

test.each(IMPD_STARTUP_STEPS)('it recovers from a kill at the step %s of a start', async (step) => {
  const wake = buildOperationKiller({
    step: { kind: WAKE_KIND, name: 'loadMemory' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const start = buildKillPoints(1);
  const next = { wrap: wake.wrap, isDying: false };

  const ctx = await setupTest({
    boundaries: {
      onStartupStep: (name) => {
        if (next.isDying && name === step) {
          start.arm();

          ignoreRejection(
            start.wrapCall(name, () => Promise.resolve()),
            'impd dies here',
          );
        }
      },
    },
    wrapDatabase: (db) => next.wrap(db),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'awake' });
  await createReadyImp(ctx.client, { name: 'stopped' });
  await createReadyImp(ctx.client, { name: 'asleep' });
  await createReadyImp(ctx.client, { name: 'waking' });

  await ctx.client.imps.stop({ name: 'stopped' });
  await ctx.client.imps.sleep({ name: 'asleep' });
  await ctx.client.imps.sleep({ name: 'waking' });

  ignoreRejection(ctx.client.imps.wake({ name: 'waking' }), 'impd dies during this call');

  await wake.stopped;

  next.wrap = start.wrapDatabase;
  next.isDying = true;

  const dying = toSettledResult(ctx.restartImpd());

  // a dead process holds nothing, so the start closes what it opened once the test has its answer
  onTestFinished(async () => {
    start.unwind();

    await dying;
  });

  await start.stopped;

  next.isDying = false;

  const ports = claimFreePorts(3);

  await ctx.restartImpd(undefined, {
    env: {
      IMP_API_PORT: String(ports.take()),
      IMP_BROKER_PORT: String(ports.take()),
      IMP_EGRESS_DNS_PORT: String(ports.take()),
    },
  });

  await ctx.imps.waitForLifecycle();

  const imps = await listImps(ctx.db);

  expect({
    imps: imps.map((imp) => [imp.name, imp.state]),
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    imps: [
      ['asleep', 'sleeping'],
      ['awake', 'running'],
      ['stopped', 'stopped'],
      ['waking', 'running'],
    ],
    broken: [],
  });
});

test.each(IMPD_STARTUP_STEPS)(
  'it goes on with the work of a start that a signal ended at the step %s, and parks none of it',
  async (step) => {
    const wake = buildOperationKiller({
      step: { kind: WAKE_KIND, name: 'loadMemory' },
      stopAt: 1,
      moment: 'after-commit',
    });

    const request = { controller: new AbortController(), isDue: false };
    const next = { wrap: wake.wrap };

    const ctx = await setupTest({
      boundaries: {
        shutdown: {
          get signal() {
            return request.controller.signal;
          },
          sleepImps: false,
        },
        onStartupStep: (name) => {
          if (request.isDue && name === step) {
            request.controller.abort();
          }
        },
      },
      wrapDatabase: (db) => next.wrap(db),
    });

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'waking' });

    await ctx.client.imps.sleep({ name: 'waking' });

    ignoreRejection(ctx.client.imps.wake({ name: 'waking' }), 'impd dies during this call');

    await wake.stopped;

    // each start has a view of the database of its own, as two processes do
    next.wrap = buildKillPoints(1).wrapDatabase;
    request.isDue = true;

    const ended = await toSettledResult(ctx.restartImpd());

    next.wrap = buildKillPoints(1).wrapDatabase;
    request.isDue = false;

    request.controller = new AbortController();

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const wakes = await readOperationsOfKind(ctx.db, WAKE_KIND);
    const after = await readImpByName(ctx.db, 'waking');

    expect({
      ended: ended.status,
      wakes: wakes.map((operation) => operation.state),
      parkings: ctx.logs.filter((line) => line.includes('parked')),
      state: after?.state,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      ended: 'rejected',
      wakes: ['succeeded'],
      parkings: [],
      state: 'running',
      broken: [],
    });
  },
);

test('it opens although a claim’s recovery hangs, once 30 seconds of its clock have passed', async () => {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const ctx = await setupTest({
    boundaries: {
      claimOwners: [
        {
          feature: 'fixture',
          recover: () => {
            reached.resolve();

            return gate.promise;
          },
        },
      ],
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await seedImpClaim(ctx, imp.id, 'fixture');

  const restarting = ctx.restartImpd();

  await reached.promise;

  ctx.advance(29_999);

  const before = await waitForOutcome(restarting, 200);

  ctx.advance(1);

  await restarting;

  const listed = await createImpClient({ url: ctx.url, token: TEST_TOKEN }).imps.list();

  expect({ before, listed: listed.map((each) => each.name) }).toStrictEqual({
    before: 'hung',
    listed: ['reed'],
  });
});

test('it closes the ports it opened when a later startup step fails', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // the claimed ports run from 10000 to 32767, so the imps' ports start above them
  const free = claimFreePorts(3);
  const apiPort = free.take();
  const dnsPort = free.take();
  const taken = Bun.listen({ hostname: '0.0.0.0', port: free.take(), socket: { data: () => {} } });

  onTestFinished(() => {
    taken.stop(true);
  });

  await expect(
    startTestImpd(stack, {
      env: {
        IMP_API_PORT: String(apiPort),
        IMP_EGRESS_DNS_PORT: String(dnsPort),
        IMP_BROKER_PORT: String(taken.port),
      },
    }),
  ).rejects.toThrow();

  const api = Bun.listen({ hostname: '0.0.0.0', port: apiPort, socket: { data: () => {} } });

  onTestFinished(() => {
    api.stop(true);
  });

  const dns = await Bun.udpSocket({ hostname: '0.0.0.0', port: dnsPort });

  onTestFinished(() => {
    dns.close();
  });

  expect(api.port).toBe(apiPort);
  expect(dns.port).toBe(dnsPort);
});

test('it opens no proxy port for an imp written to its database after it stops', async () => {
  const ctx = await setupTest();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  const stopped = ctx.impd;

  await ctx.restartImpd();

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'late', imageName: image.name, imageArtifactId: image.id }),
  );

  await waitFor(() => {
    expect(ctx.impd.proxy.readImpPort(imp.id)).not.toBeNull();
  });

  expect(stopped.proxy.readImpPort(imp.id)).toBeNull();
});

test('it waits for the grant sync an imp write started before it stops', async () => {
  const grantReads = buildQueryGate('grants');

  const ctx = await setupTest({ wrapDatabase: grantReads.wrap });

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  grantReads.arm();

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'late', imageName: image.name, imageArtifactId: image.id }),
  );

  await grantReads.reached;

  const steps = await ctx.impd.stop({ sleepImps: false, stepMaxMs: 50 });

  expect(steps[0]).toStrictEqual({ step: 'db-writes', outcome: 'timed-out' });
});

test('it removes a system drive that no imp uses when it boots', async () => {
  const ctx = await setupTest();

  const stale = buildSystemDrivePath(ctx.dataDir, 'e2'.repeat(32));

  await writeFile(stale, 'stale');

  await ctx.restartImpd();

  await expect(Bun.file(stale).exists()).resolves.toBeFalse();
});

test('it removes a builder that a stopped impd left when it boots', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'imp-build-left',
      imageName: image.name,
      imageArtifactId: image.id,
      kind: 'builder',
    }),
  );

  await ctx.restartImpd();

  expect(lines).toContain(
    'INFO impd.image imp=imp-build-left removing a builder that a stopped impd left',
  );

  await expect(listImps(ctx.db)).resolves.toStrictEqual([]);
});

test('it puts an imp to sleep once the clock passes its idle timeout', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'ubuntu', 'rootfs.ext4'), 'rootfs');

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'ubuntu', digest: 'sha256:ubuntu', sizeBytes: 6 }),
  );

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.impd.idle.runCheck();

  const before = await readImpByName(ctx.db, 'dev');

  ctx.advance(ctx.config.idleTimeoutS * 1000 + 1);

  await ctx.impd.idle.runCheck();

  const after = await readImpByName(ctx.db, 'dev');

  expect([before?.state, after?.state]).toStrictEqual(['running', 'sleeping']);
});

test.each([
  {
    layout: 'a checkpointed database',
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await db.destroy();

      await copyFile(source, path);
    },
  },
  {
    layout: 'a compatible WAL with no scratch directory',
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await createImage(db, buildMockNewImage({ name: 'from-wal' }));
      await copyFile(source, path);
      await copyFile(`${source}-wal`, `${path}-wal`);

      updateEnv('TMPDIR', '/dev/null');
    },
  },
  {
    layout: 'a hot rollback journal with an uncommitted migration',
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      await db.destroy();

      await copyFile(source, path);

      seedHotMigrationJournal(path, 'insert');
    },
  },
  {
    layout: 'a database started with no optional parts',
    parts: 'none' as const,
    prepare: async (db: DirectImpDatabase, _source: string, path: string) => {
      await dropEmptyLegacyTable(db, 'imp_leases');
      await dropEmptyLegacyTable(db, 'trusted_issuers');
      await dropEmptyLegacyTable(db, 'peer_nonces');
      await runSql(db, 'VACUUM INTO ?', [path]);

      return async (impd: Impd) => {
        const history = await runSql(impd.db, 'SELECT name FROM kysely_migration ORDER BY name');

        expect(history).toStrictEqual(
          Object.keys(CORE_MIGRATIONS)
            .toSorted()
            .map((name) => ({ name })),
        );
      };
    },
  },
  {
    layout: 'a populated migration 084 database',
    seedThrough: '084_label_file_holds',
    prepare: async (db: DirectImpDatabase, source: string, path: string) => {
      const dataDir = dirname(source);

      const image = {
        id: 'saved-files',
        name: 'saved-image',
        digest: 'sha256:saved-image',
        ref: 'registry.example/saved:v1',
        arch: readHostGuestArch(),
      };

      await runSql(
        db,
        `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, source_digest,
           meta, created_at, last_used_at)
         VALUES (?, 'image', ?, 'ready', '["disk"]', 6, ?, ?, 1, 1)`,
        [
          image.id,
          image.digest,
          image.digest,
          JSON.stringify({ ref: image.ref, arch: image.arch }),
        ],
      );

      await runSql(
        db,
        "INSERT INTO file_holds (artifact_id, holder, label) VALUES (?, 'images', ?)",
        [image.id, image.name],
      );

      const imp = await createImp(
        db,
        buildMockNewImp({
          name: 'saved-imp',
          imageName: image.name,
          imageArtifactId: image.id,
          imageDigest: image.digest,
        }),
      );

      const disk = buildImpPaths(dataDir, imp.id).disk;

      await Bun.write(buildImagePaths(dataDir, image.digest).rootfs, 'rootfs');
      await Bun.write(disk, 'saved disk');

      await seedImpFact(db, imp.id, { kind: 'stopped' });
      await runSql(db, 'VACUUM INTO ?', [path]);

      return async (impd: Impd, apiPort: number) => {
        const client = createImpClient({ url: `http://127.0.0.1:${apiPort}`, token: TEST_TOKEN });

        const imps = await client.imps.list();
        const images = await client.images.list();

        const migration = await runSql(
          impd.db,
          'SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1',
        );

        const imageMetadata = await impd.db
          .selectFrom('image_file_metadata')
          .select(['files_id', 'ref', 'arch'])
          .execute();

        const diskContents = await Bun.file(disk).text();

        expect({
          started: impd.isStarted(),
          imps: imps.map((entry) => ({ id: entry.id, name: entry.name, state: entry.state })),
          images: images.map((entry) => ({ id: entry.id, name: entry.name, digest: entry.digest })),
          imageMetadata,
          diskContents,
          migration,
        }).toStrictEqual({
          started: true,
          imps: [{ id: imp.id, name: imp.name, state: 'stopped' }],
          images: [{ id: image.id, name: image.name, digest: image.digest }],
          imageMetadata: [{ files_id: image.id, ref: image.ref, arch: image.arch }],
          diskContents: 'saved disk',
          migration: [{ name: Object.keys(REGISTERED_MIGRATIONS).toSorted().at(-1) }],
        });
      };
    },
  },
])(
  'it starts from $layout, clears staging, and closes the host database on stop',
  async (fixture) => {
    const stack = new AsyncDisposableStack();

    onTestFinished(() => stack.disposeAsync());

    const dataDir = await mkdtemp(join(tmpdir(), 'create-impd-'));

    stack.defer(() => rm(dataDir, { recursive: true, force: true }));

    // the claimed ports run from 10000 to 32767, so the imps' ports start above them
    const ports = claimFreePorts(3);

    const config = {
      ...loadConfig({
        IMP_DATA_DIR: dataDir,
        IMP_JAILER: 'false',
        IMP_GUEST_NETNS: 'false',
        IMP_BOOT_TEMPLATES: 'false',
        IMP_SSH_PORT: '0',
        IMP_PORT_BASE: '40000',
        IMP_API_PORT: String(ports.take()),
        IMP_BROKER_PORT: String(ports.take()),
        IMP_EGRESS_DNS_PORT: String(ports.take()),
      }),
      defaultDiskBytes: 0,
    };

    const drive = 'd1'.repeat(32);
    const systemDrivePath = buildSystemDrivePath(dataDir, drive);
    const databasePath = join(dataDir, 'db', 'imp.sqlite');
    const sourcePath = join(dataDir, 'source.sqlite');
    const db = createUnmigratedDatabase(sourcePath);
    const scratch = process.env['TMPDIR'];
    const imageTars = buildImageTarsDir(dataDir);
    const partialCopy = join(dataDir, 'db-copies', 'interrupted.sqlite.partial');

    await mkdir(buildSystemDrivesDir(dataDir), { recursive: true });
    await writeFile(systemDrivePath, drive);
    await mkdir(dirname(databasePath));
    await mkdir(imageTars);
    await writeFile(join(imageTars, 'interrupted.tar'), 'unfinished tar');
    await mkdir(dirname(partialCopy));
    await writeFile(partialCopy, 'unfinished copy');

    const seedThrough = fixture.seedThrough;
    const selected = fixture.parts === 'none' ? CORE_MIGRATIONS : REGISTERED_MIGRATIONS;

    const seedMigrations =
      seedThrough === undefined
        ? selected
        : Object.fromEntries(Object.entries(selected).filter(([name]) => name <= seedThrough));

    await runMigrations(db, seedMigrations);

    db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');

    const verifyContents = await fixture.prepare(db, sourcePath, databasePath);

    await db.destroy();

    const vmm = buildStubVmm();
    const opened: string[] = [];

    const impd = await createImpd(config, {
      fetch,
      runCommand,
      runStreamed,
      createStreamRunner,
      spawn: Bun.spawn,
      spawnSync: Bun.spawnSync,
      openDatabase: openDatabaseFile,
      readMke2fsTarFailure: () => {
        updateEnv('TMPDIR', scratch);

        return Promise.resolve(null);
      },
      openHostDatabase: (path, now, parts) => {
        opened.push(path);

        return openHostDatabase(path, now, parts);
      },
      ...(fixture.parts !== undefined && { parts: fixture.parts }),
      rootToken: TEST_TOKEN,
      clock: { ...createFakeClock(), now: Date.now },
      operationIds: buildTimeSortedIds(),
      storage: createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      }),
      systemFiles: {
        arch: 'x86_64',
        kernelPath: join(dataDir, 'system', 'vmlinux'),
        systemDrivePath,
        info: {
          guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
          systemDrive: { sha256: drive },
        },
      },
      readDiskSpace: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }),
      readIdentity: (files, ipv6Prefix) => ({
        arch: 'x86_64',
        firecrackerVersion: 'v1.17.0',
        snapshotVersion: 'v12.0.0',
        hostKernel: 'test',
        guestKernel: files.info.guestKernel.sha256,
        systemDrive: files.info.systemDrive.sha256,
        systemDrivePath: files.systemDrivePath,
        cpuModel: 'Test CPU',
        cpuFlags: 'test-flags',
        ipv6Prefix,
      }),
      resolveIpv6: () => Promise.resolve(null),
      readTailscale: readNoTailscale,
      cgroups: buildStubCpuCgroups().cgroups,
      vms: vmm.startGeneration(),
      taps: {
        setupTap: () => Promise.resolve(),
        removeTap: () => Promise.resolve(),
        readMac: () => null,
      },
      broker: {
        installBundle: () => Promise.resolve(),
        resolveTunnelTarget: () => Promise.reject(new Error('no network in tests')),
      },
      egress: {
        runNft: () => Promise.resolve(),
        flushConnections: () => Promise.resolve(),
        flushPair: () => Promise.resolve(),
        readForwardRules: () => Promise.resolve(''),
        forward: () => Promise.reject(new Error('no upstream in tests')),
        resolveExact: () => Promise.resolve([]),
      },
      reach: {
        readConnected4: () => Promise.resolve(['172.17.0.0/16']),
        readConnected6: () => Promise.resolve([]),
        readUplinks: () => Promise.resolve({ ipv4: ['eth0'], ipv6: [] }),
      },
      host: buildStubHostResources({
        readVmRam: (handle) => {
          const ram = vmm.findPid(handle.vmId) === null ? null : { ramMib: 300, hugetlbMib: 0 };

          return Promise.resolve(ram);
        },
        readVmMemory: (handle) => {
          const isAlive = vmm.findPid(handle.vmId) !== null;
          const memory = isAlive ? { ramMib: 300, rssMib: 340 } : { ramMib: null, rssMib: null };

          return Promise.resolve(memory);
        },
      }),
      imps: { growFilesystem: () => Promise.resolve(false) },
      freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
      tickerTimer: buildStubTickerTimer().timer,
      proxyPorts: { proxy: 0, slot: () => 0 },
      images: { seedRef: null },
    });

    stack.defer(async () => {
      await impd.stop({ sleepImps: false });
    });

    await impd.ready;
    await verifyContents?.(impd, config.apiPort);

    await impd.stop({ sleepImps: false });

    expect(opened).toStrictEqual([databasePath]);
    expect(existsSync(imageTars)).toBeFalse();
    expect(existsSync(partialCopy)).toBeFalse();

    await expect(impd.db.selectFrom('imps').select('id').execute()).rejects.toThrow();
  },
);

test('it opens a restored database without the host worker failure handler', async () => {
  await using stack = new AsyncDisposableStack();

  const time = '2026-01-05T00:00:00Z';

  const manifest = {
    version: 1,
    runId: 'orchard',
    createdAt: time,
    imps: [],
    images: [],
    database: { file: BACKUP_TREE.database, sizeBytes: 1024 },
  };

  const host = await startTestImpd(stack, {
    frozenClockMs: Date.parse(time),
    env: { IMP_BACKUP_REPOSITORY: 'store', IMP_BACKUP_PASSWORD_FILE: 'password-file' },
    boundaries: {
      openHostDatabase: () => Promise.reject(new Error('used the primary opener')),
      openDatabase: () =>
        Promise.reject(new ImpdError('SERVICE_UNAVAILABLE', { message: 'copy failed to open' })),
      runCommand: (argv, options) => {
        if (!argv.includes('restic')) {
          return runCommand(argv, options);
        }

        const stdout = argv.includes('snapshots')
          ? JSON.stringify([{ id: 'orchard', time, paths: [] }])
          : JSON.stringify(manifest);

        return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
      },
    },
  });

  await expect(host.client.backups.restore({ all: true })).rejects.toThrow('copy failed to open');
});

// The test harness waits for the default image's seed, so this test boots impd itself.
test('it answers /health without a token, not ready before the default image is seeded', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'create-impd-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  // the seed's builder waits on the stub oci-fetch's fetch of the builder image, which holds
  // until its directory goes
  const ociFetchDir = await mkdtemp(join(tmpdir(), 'create-impd-oci-fetch-'));

  const ociFetch = createStubOciFetch({
    directory: ociFetchDir,
    images: [{ ref: DEFAULT_BUILD_IMAGE, digest: `sha256:${'c'.repeat(64)}`, fetch: 'hang' }],
  });

  updateEnv('PATH', ociFetch.path);

  const db = await openMigratedCopy(Date.now);

  stack.defer(() => db.destroy());

  // the claimed ports run from 10000 to 32767, so the imps' ports start above them
  const ports = claimFreePorts(3);

  const config = {
    ...loadConfig({
      IMP_DATA_DIR: dataDir,
      IMP_JAILER: 'false',
      IMP_GUEST_NETNS: 'false',
      IMP_BOOT_TEMPLATES: 'false',
      IMP_SSH_PORT: '0',
      IMP_PORT_BASE: '40000',
      IMP_API_PORT: String(ports.take()),
      IMP_BROKER_PORT: String(ports.take()),
      IMP_EGRESS_DNS_PORT: String(ports.take()),
    }),
    defaultDiskBytes: 0,
  };

  const drive = 'd1'.repeat(32);
  const systemDrivePath = buildSystemDrivePath(dataDir, drive);

  await mkdir(buildSystemDrivesDir(dataDir), { recursive: true });
  await writeFile(systemDrivePath, drive);

  const vmm = buildStubVmm();

  const impd = await createImpd(config, {
    fetch,
    runCommand,
    runStreamed,
    createStreamRunner,
    spawn: Bun.spawn,
    spawnSync: Bun.spawnSync,
    openDatabase: openDatabaseFile,
    db,
    rootToken: TEST_TOKEN,
    clock: { ...createFakeClock(), now: Date.now },
    operationIds: buildTimeSortedIds(),
    storage: createXfsBackend({
      run: runCommand,
      now: Date.now,
      dataDir,
      cloneFile: (source, target) => copyFile(source, target),
    }),
    systemFiles: {
      arch: 'x86_64',
      kernelPath: join(dataDir, 'system', 'vmlinux'),
      systemDrivePath,
      info: {
        guestKernel: { version: '6.1.188', sha256: 'a'.repeat(64) },
        systemDrive: { sha256: drive },
      },
    },
    readDiskSpace: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }),
    readIdentity: (files, ipv6Prefix) => ({
      arch: 'x86_64',
      firecrackerVersion: 'v1.17.0',
      snapshotVersion: 'v12.0.0',
      hostKernel: 'test',
      guestKernel: files.info.guestKernel.sha256,
      systemDrive: files.info.systemDrive.sha256,
      systemDrivePath: files.systemDrivePath,
      cpuModel: 'Test CPU',
      cpuFlags: 'test-flags',
      ipv6Prefix,
    }),
    resolveIpv6: () => Promise.resolve(null),
    readTailscale: readNoTailscale,
    cgroups: buildStubCpuCgroups().cgroups,
    vms: vmm.startGeneration(),
    taps: {
      setupTap: () => Promise.resolve(),
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    broker: {
      installBundle: () => Promise.resolve(),
      resolveTunnelTarget: () => Promise.reject(new Error('no network in tests')),
    },
    egress: {
      runNft: () => Promise.resolve(),
      flushConnections: () => Promise.resolve(),
      flushPair: () => Promise.resolve(),
      readForwardRules: () => Promise.resolve(''),
      forward: () => Promise.reject(new Error('no upstream in tests')),
      resolveExact: () => Promise.resolve([]),
    },
    reach: {
      readConnected4: () => Promise.resolve(['172.17.0.0/16']),
      readConnected6: () => Promise.resolve([]),
      readUplinks: () => Promise.resolve({ ipv4: ['eth0'], ipv6: [] }),
    },
    host: buildStubHostResources({
      readVmRam: (handle) => {
        const ram = vmm.findPid(handle.vmId) === null ? null : { ramMib: 300, hugetlbMib: 0 };

        return Promise.resolve(ram);
      },
      readVmMemory: (handle) => {
        const isAlive = vmm.findPid(handle.vmId) !== null;
        const memory = isAlive ? { ramMib: 300, rssMib: 340 } : { ramMib: null, rssMib: null };

        return Promise.resolve(memory);
      },
    }),
    imps: { growFilesystem: () => Promise.resolve(false) },
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
    tickerTimer: buildStubTickerTimer().timer,
    proxyPorts: { proxy: 0, slot: () => 0 },
    images: { seedRef: 'seed.test/ubuntu:24.04' },
  });

  stack.defer(async () => {
    await impd.stop({ sleepImps: false });
  });

  // deferred last, so the held fetch ends and the seed fails before impd stops
  stack.defer(() => rm(ociFetchDir, { recursive: true, force: true }));

  await waitFor(() => {
    expect(ociFetch.readCalls()).toContainEqual(expect.toStartWith('config '));
  });

  const response = await fetch(`http://127.0.0.1:${config.apiPort}/health`);
  const body: unknown = await response.json();

  expect(body).toStrictEqual({ status: 'ok', ready: false, warnings: [] });

  await rm(ociFetchDir, { recursive: true, force: true });
  await impd.ready;

  const after = await fetch(`http://127.0.0.1:${config.apiPort}/health`);
  const ready: unknown = await after.json();

  expect(ready).toStrictEqual({ status: 'ok', ready: true, warnings: [] });
});

test('it sends a build stream its progress at the keepalive gap it is given', async () => {
  const repeat = buildStubRepeat();

  const client = new AbortController();

  onTestFinished(() => {
    client.abort();
  });

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'create-impd-build-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onBuild: () => ({ stall: true }),
  });

  const harness = await startBuilderImpd(stack, builder, {
    dataDir: join(directory, 'data'),
    frozenClockMs: Date.UTC(2026, 0, 1),
    boundaries: { keepaliveMs: 20, keepaliveRepeat: repeat.repeat },
  });

  const uploaded = await harness.impd.api.app.handle(
    new Request(`http://impd.test${BUILD_CONTEXT_PATH}?name=web`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      body: createFilesTar(directory, { Dockerfile: 'FROM scratch\n' }),
    }),
  );

  const answer: unknown = await uploaded.json();

  const upload = BuildContextUploadSchema.parse(answer);

  const events = await harness.client.images.buildStream(
    { upload: upload.id },
    { signal: client.signal },
  );

  const first = await events.next();

  await waitFor(() => {
    expect(repeat.countRunning(20)).toBe(1);
  });

  repeat.tick(20);

  const second = await events.next();

  await waitFor(() => {
    expect(repeat.countRunning(20)).toBe(1);
  });

  repeat.tick(20);

  const third = await events.next();

  await waitFor(() => {
    expect(repeat.countRunning(20)).toBe(1);
  });

  repeat.tick(20);

  const fourth = await events.next();

  expect([first.value, second.value, third.value, fourth.value]).toStrictEqual([
    { type: 'progress', phase: 'build', elapsedMs: 0 },
    { type: 'progress', phase: 'build', elapsedMs: 0 },
    { type: 'progress', phase: 'build', elapsedMs: 0 },
    { type: 'progress', phase: 'build', elapsedMs: 0 },
  ]);
});

test('it prunes an event older than 7 days once the hourly prune comes round', async () => {
  const ctx = await setupTest();

  await ctx.db.log.write(
    {
      ev: 'GovernorDecision',
      impId: 'imp-1',
      decision: 'admitted',
      name: 'old',
      trigger: 'wake',
      usedMib: 512,
      budgetMib: 4096,
    },
    ctx.now(),
  );

  ctx.advance(7 * 86_400_000 + 3_600_000);

  const kind = await waitFor(async () => {
    const after = await ctx.db.log.readAfter(0, 10);

    expect(after.kind).toBe('reset');

    return after.kind;
  });

  expect(kind).toBe('reset');
});

test('it parks an unknown operation before reconciling imps at startup', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const [dev] = await listImps(ctx.db);

  invariant(dev !== undefined);

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: { cut: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: Date.UTC(2026, 0, 1),
      },
      buildTimeSortedIds(),
    ),
  );

  const stored = await readOperationsOfKind(ctx.db, shelf.kind);

  const lines = captureImpdLogs();

  const before = await readEventsAfter(ctx.db, { after: 0, limit: 1000 });

  invariant(before.kind === 'events');

  const head = before.events.at(-1)?.seq ?? 0;

  ctx.fake.alive.delete(getStubPid(ctx.fake, dev));

  await ctx.restartImpd();

  const after = await readEventsAfter(ctx.db, { after: head, limit: 1000 });

  invariant(after.kind === 'events');

  expect({
    events: after.events.map((event) => event.kind),
    operations: await readOperationsOfKind(ctx.db, shelf.kind),
    startup: lines.filter(
      (line) => line.includes(queued.operationId) || line.includes('firecracker is gone'),
    ),
  }).toStrictEqual({
    events: ['ImpChanged'],
    operations: stored,
    startup: [
      expect.stringContaining('parked: no operation of kind shelf.build is defined'),
      expect.stringContaining('imp=dev firecracker is gone'),
    ],
  });
});

test('it finishes the startup recovery of a publish that waits for a seal, with no reconciler running yet', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const [image] = await readArtifacts(ctx.db);

  invariant(image !== undefined);

  // only the shape of the operation is read, to queue it; impd's own runner runs it
  const [publish] = createArtifactSets({
    db: ctx.db,
    storage: ctx.storage,
    now: ctx.now,
    hashParts: (paths, signal) => runPartHashes(paths, signal, runCommand),
    diskBudget: ctx.diskBudget,
    findRunner: () => {
      throw new Error('this definition only queues the operation');
    },
    findArtifacts: () => ctx.artifacts,
    repositories: {},
    connectPeer: () => {
      throw new Error('this definition only queues the operation');
    },
    readPeerCall: () => Promise.reject(new Error('this definition only queues the operation')),
  }).definitions;

  invariant(publish !== undefined);

  await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      publish,
      {
        params: {
          requestId: 'request-1',
          name: 'set-1',
          repositoryKind: 'registry',
          artifactIds: [image.id],
          holder: 'pin:test',
          annotations: {},
          streamIds: [],
        },
        principal: 'impd',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: Date.UTC(2026, 0, 1),
      },
      buildTimeSortedIds(),
    ),
  );

  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, ARTIFACT_PUBLISH_KIND);
  const [sealed] = await readArtifacts(ctx.db);

  expect({ state: operation?.state, hasDigest: sealed?.digest !== null }).toStrictEqual({
    state: 'failed',
    hasDigest: true,
  });
});

test('it finishes the startup recovery of a fetch that a restart cut by reading a signed set from the peer', async () => {
  const sender = await createStubPeerHost([]);

  const requests: string[] = [];

  const ctx = await setupTest({
    boundaries: {
      moves: {
        fetch: (request) => {
          requests.push(new URL(request.url).pathname);

          return signPeerAnswer(
            sender.signer,
            { method: request.method, targetUri: request.url, headers: request.headers },
            Response.json({
              schemaVersion: 2,
              mediaType: INDEX_MEDIA_TYPE,
              manifests: [],
              annotations: {},
            }),
          );
        },
      },
    },
  });

  await ctx.client.hosts.trust({
    name: 'sender',
    key: sender.key,
    url: 'http://100.64.0.2:7070',
  });

  // only the shape of the operation is read, to queue it; impd's own runner runs it
  const [, fetch] = createArtifactSets({
    db: ctx.db,
    storage: ctx.storage,
    now: ctx.now,
    hashParts: (paths, signal) => runPartHashes(paths, signal, runCommand),
    diskBudget: ctx.diskBudget,
    findRunner: () => {
      throw new Error('this definition only queues the operation');
    },
    findArtifacts: () => ctx.artifacts,
    repositories: {},
    connectPeer: () => {
      throw new Error('this definition only queues the operation');
    },
    readPeerCall: () => Promise.reject(new Error('this definition only queues the operation')),
  }).definitions;

  invariant(fetch !== undefined);

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 't1', kind: 'set', set_secret: 's', peer_issuer: sender.issuer }),
  );

  await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      fetch,
      {
        params: {
          requestId: 'request-1',
          name: 'move/t1',
          repository: {
            kind: 'peer',
            url: 'http://100.64.0.2:7070',
            issuer: sender.issuer,
            ticketId: 't1',
          },
          holder: 'pin:test',
          tags: 'drop',
          maxBytes: null,
          roomBytes: null,
          stream: null,
          history: null,
          indexDigest: null,
        },
        principal: 'impd',
        targetId: null,
        parentId: null,
        retryKey: null,
        now: Date.UTC(2026, 0, 1),
      },
      buildTimeSortedIds(),
    ),
  );

  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, ARTIFACT_FETCH_KIND);

  expect({ requests, state: operation?.state }).toStrictEqual({
    requests: ['/move/set/index'],
    state: 'succeeded',
  });
});

test.each([
  { moment: 'before-commit', netns: 'false' },
  { moment: 'after-commit', netns: 'false' },
  { moment: 'before-commit', netns: 'true' },
  { moment: 'after-commit', netns: 'true' },
] as const)(
  'it finishes a create that a restart cut, or leaves nothing of it, wherever impd dies $moment with namespaces $netns',
  async (row) => {
    const outcomes: {
      stopAt: number;
      state: string;
      operation: string;
      vms: number;
      broken: string[];
      nics: Awaited<ReturnType<typeof readAttachedNics>>;
    }[] = [];

    // the writes of the operations that create the other imp, which the death skips
    await using baselineStack = new AsyncDisposableStack();

    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: row.moment,
    });

    const baselineCtx = await startTestImpd(baselineStack, {
      env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
      frozenClockMs: Date.UTC(2026, 0, 1),
      wrapDatabase: baseline.wrap,
    });

    await baselineCtx.createTestImage('ubuntu');

    await createReadyImp(baselineCtx.client, { name: 'other' });

    const setupWrites = baseline.countWrites();

    for (let stopAt = setupWrites + 1; ; stopAt += 1) {
      invariant(stopAt < setupWrites + 40, 'the boot never ran to its end');

      await using stack = new AsyncDisposableStack();

      const killer = buildOperationKiller({ stopAt, moment: row.moment });

      const ctx = await startTestImpd(stack, {
        env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
        frozenClockMs: Date.UTC(2026, 0, 1),
        wrapDatabase: killer.wrap,
      });

      await ctx.createTestImage('ubuntu');

      await createReadyImp(ctx.client, { name: 'other' });

      const creating = createReadyImp(ctx.client, { name: 'dev' });

      const race = await Promise.race([
        creating.then(() => 'created'),
        killer.stopped.then(() => 'killed'),
      ]);

      if (race === 'created') {
        break;
      }

      await ctx.restartImpd();

      const operations = await ctx.client.operations.list();

      const ended = await Promise.all(
        operations.map((operation) => waitForOperation(ctx.client, operation.id)),
      );

      const imp = await readImpByName(ctx.db, 'dev');

      outcomes.push({
        stopAt,
        state: imp?.state ?? 'missing',
        operation: ended.find((operation) => operation.impId === imp?.id)?.state ?? 'missing',
        vms: ctx.fake.alive.size,
        broken: await readBrokenInvariants(ctx, true),
        nics: await readAttachedNics(ctx),
      });
    }

    // the other imp keeps its VM, and the cut create ends with an imp that runs or with none
    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) =>
      outcome.state === 'running'
        ? outcome.vms === 2 && outcome.operation === 'succeeded'
        : outcome.vms === 1 && outcome.state === 'missing',
    );

    expect(outcomes.flatMap((outcome) => outcome.broken)).toBeEmpty();

    // each VM attached to the tap and the namespace that its own lease names, and the two leases differ
    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) =>
      outcome.nics.every(
        (nic) =>
          nic.observed !== null &&
          nic.leased !== null &&
          (nic.observed.netns !== null) === (row.netns === 'true') &&
          nic.observed.netns === nic.leased.netns &&
          nic.observed.tap === nic.leased.tap,
      ),
    );

    expect(outcomes).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) =>
        new Set(outcome.nics.map((nic) => `${nic.leased?.netns}/${nic.leased?.tap}`)).size ===
        outcome.nics.length,
    );

    expect(outcomes.map((outcome) => outcome.state)).toContain('running');
  },
);

test.each([
  { moment: 'before-commit', netns: 'false' },
  { moment: 'after-commit', netns: 'false' },
  { moment: 'before-commit', netns: 'true' },
  { moment: 'after-commit', netns: 'true' },
] as const)(
  'it leaves every imp one VM or none, restores no memory that a guest resumed from, and finishes a wake cut in its resume, wherever impd dies $moment with namespaces $netns',
  async (row) => {
    const outcomes: {
      stopAt: number;
      state: string;
      vms: number;
      isSpentMemoryKept: boolean;
      loads: number;
      resumed: number;
      cutResume: boolean;
      broken: string[];
      nics: Awaited<ReturnType<typeof readAttachedNics>>;
    }[] = [];

    // the writes of the operations that create the other imp, and create and sleep the imp that wakes,
    // which the death skips
    await using baselineStack = new AsyncDisposableStack();

    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: row.moment,
    });

    const baselineCtx = await startTestImpd(baselineStack, {
      env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
      frozenClockMs: Date.UTC(2026, 0, 1),
      wrapDatabase: baseline.wrap,
    });

    await baselineCtx.createTestImage('ubuntu');

    await createReadyImp(baselineCtx.client, { name: 'other' });
    await createReadyImp(baselineCtx.client, { name: 'dev' });

    await baselineCtx.client.imps.sleep({ name: 'dev' });

    const setupWrites = baseline.countWrites();

    for (let stopAt = setupWrites + 1; ; stopAt += 1) {
      invariant(stopAt < setupWrites + 40, 'the wake never ran to its end');

      await using stack = new AsyncDisposableStack();

      const killer = buildOperationKiller({ stopAt, moment: row.moment });

      const ctx = await startTestImpd(stack, {
        env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
        frozenClockMs: Date.UTC(2026, 0, 1),
        wrapDatabase: killer.wrap,
      });

      await ctx.createTestImage('ubuntu');

      await createReadyImp(ctx.client, { name: 'other' });
      await createReadyImp(ctx.client, { name: 'dev' });

      await ctx.client.imps.sleep({ name: 'dev' });

      const waking = ctx.client.imps.wake({ name: 'dev' });

      const ended = await Promise.race([
        waking.then(() => 'woke'),
        killer.stopped.then(() => 'killed'),
      ]);

      if (ended === 'woke') {
        break;
      }

      const [wake] = await readOperationsOfKind(ctx.db, WAKE_KIND);

      const resume = wake?.steps.find((step) => step.name === 'resume');

      await ctx.restartImpd();

      const imp = await readImpByName(ctx.db, 'dev');

      invariant(imp);

      const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

      const taggedMemory =
        tagged === undefined ? null : await ctx.storage.openPart(tagged.storageKey, 'mem');

      outcomes.push({
        stopAt,
        state: imp.state,
        vms: ctx.fake.alive.size,
        isSpentMemoryKept:
          taggedMemory !== null && ctx.fake.usedSnapshots.has(dirname(taggedMemory)),
        loads: ctx.fake.loads.length,
        resumed: ctx.fake.usedSnapshots.size,
        cutResume: resume?.state === 'running',
        broken: await readBrokenInvariants(ctx, true),
        nics: await readAttachedNics(ctx),
      });
    }

    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) =>
      outcome.state === 'running' ? outcome.vms === 2 : outcome.vms === 1,
    );

    // each VM attached to the namespace and the tap that its own lease names, and the leases differ
    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) =>
      outcome.nics.every(
        (nic) =>
          nic.observed !== null &&
          nic.leased !== null &&
          (nic.observed.netns !== null) === (row.netns === 'true') &&
          nic.observed.netns === nic.leased.netns &&
          nic.observed.tap === nic.leased.tap,
      ),
    );

    expect(outcomes).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) =>
        new Set(outcome.nics.map((nic) => `${nic.leased?.netns}/${nic.leased?.tap}`)).size ===
        outcome.nics.length,
    );

    expect(outcomes).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) => !outcome.isSpentMemoryKept,
    );

    // no memory that a guest resumed from keeps its sleep tag, and no staging outlives its operation
    expect(outcomes.flatMap((outcome) => outcome.broken)).toBeEmpty();

    // a restart resumes a loaded VM, and never loads the same memory a second time
    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) => outcome.loads <= 1);

    // a running imp has a guest that resumed, so a recovery that skips the resume call fails here
    expect(outcomes.filter((outcome) => outcome.state === 'running')).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) => outcome.resumed === 1,
    );

    expect(outcomes.filter((outcome) => outcome.cutResume)).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) => outcome.state === 'running',
    );

    expect(outcomes.map((outcome) => outcome.cutResume)).toContain(true);
  },
);

test.each([
  {
    name: 'fails and undoes a wake cut in its load whose lease was released, and keeps its memory asleep',
    netns: 'false',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'release',
    expected: { operation: 'failed', state: 'sleeping', vms: 1, hasMemory: true, resumed: 0 },
  },
  {
    name: 'fails and undoes a wake cut in its load whose lease was released, with namespaces on',
    netns: 'true',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'release',
    expected: { operation: 'failed', state: 'sleeping', vms: 1, hasMemory: true, resumed: 0 },
  },
  {
    name: 'fails and undoes a wake whose load finished and was cut before its commit when its lease was released, and never resumes the guest',
    netns: 'false',
    moment: 'before-commit',
    isCut: (steps: ReadonlyMap<string, string>, loads: number) =>
      steps.get('loadMemory') === 'running' && loads === 1,
    change: 'release',
    expected: { operation: 'failed', state: 'sleeping', vms: 1, hasMemory: true, resumed: 0 },
  },
  {
    name: 'fails and undoes a wake whose load finished and was cut before its commit when its lease was released, with namespaces on',
    netns: 'true',
    moment: 'before-commit',
    isCut: (steps: ReadonlyMap<string, string>, loads: number) =>
      steps.get('loadMemory') === 'running' && loads === 1,
    change: 'release',
    expected: { operation: 'failed', state: 'sleeping', vms: 1, hasMemory: true, resumed: 0 },
  },
  {
    name: 'resumes a wake stored with no lease ID by the slot of its imp',
    netns: 'false',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'forget-lease-id',
    expected: { operation: 'succeeded', state: 'running', vms: 2, hasMemory: false, resumed: 1 },
  },
  {
    name: 'resumes a wake stored with no lease ID by the slot of its imp, with namespaces on',
    netns: 'true',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'forget-lease-id',
    expected: { operation: 'succeeded', state: 'running', vms: 2, hasMemory: false, resumed: 1 },
  },
  {
    name: 'loads a cut wake onto a host tap that impd makes again, when the container restart took the taps',
    netns: 'false',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'clear-taps',
    expected: { operation: 'succeeded', state: 'running', vms: 2, hasMemory: false, resumed: 1 },
  },
  {
    name: 'starts impd and fails a cut wake whose host tap cannot be made again, and keeps its memory asleep',
    netns: 'false',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) =>
      steps.get('launch') === 'succeeded' && steps.get('loadMemory') === 'running',
    change: 'fail-taps',
    expected: { operation: 'failed', state: 'sleeping', vms: 1, hasMemory: true, resumed: 0 },
  },
  {
    name: 'fails a wake cut in its resume whose lease was released, never resumes the guest and leaves the imp stopped',
    netns: 'false',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) => steps.get('resume') === 'running',
    change: 'release',
    expected: { operation: 'failed', state: 'stopped', vms: 1, hasMemory: false, resumed: 0 },
  },
  {
    name: 'fails a wake cut in its resume whose lease was released, with namespaces on',
    netns: 'true',
    moment: 'after-commit',
    isCut: (steps: ReadonlyMap<string, string>) => steps.get('resume') === 'running',
    change: 'release',
    expected: { operation: 'failed', state: 'stopped', vms: 1, hasMemory: false, resumed: 0 },
  },
] as const)('it $name', async (row) => {
  const outcome: {
    operation: string;
    state: string;
    vms: number;
    vmHolders: string[];
    hasMemory: boolean;
    resumed: number;
    isOnOwnLease: boolean;
  }[] = [];

  await using baselineStack = new AsyncDisposableStack();

  const baseline = buildOperationKiller({
    stopAt: Number.MAX_SAFE_INTEGER,
    moment: row.moment,
  });

  const baselineCtx = await startTestImpd(baselineStack, {
    env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
    frozenClockMs: Date.UTC(2026, 0, 1),
    wrapDatabase: baseline.wrap,
  });

  await baselineCtx.createTestImage('ubuntu');

  await createReadyImp(baselineCtx.client, { name: 'other' });
  await createReadyImp(baselineCtx.client, { name: 'dev' });

  await baselineCtx.client.imps.sleep({ name: 'dev' });

  const setupWrites = baseline.countWrites();

  for (let stopAt = setupWrites + 1; outcome.length === 0; stopAt += 1) {
    invariant(stopAt < setupWrites + 40, 'no kill cut a wake where the row needs it');

    await using stack = new AsyncDisposableStack();

    const killer = buildOperationKiller({ stopAt, moment: row.moment });

    const ctx = await startTestImpd(stack, {
      env: { ...readImpEnv(), IMP_GUEST_NETNS: row.netns },
      frozenClockMs: Date.UTC(2026, 0, 1),
      wrapDatabase: killer.wrap,
    });

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'other' });
    await createReadyImp(ctx.client, { name: 'dev' });

    await ctx.client.imps.sleep({ name: 'dev' });

    const waking = ctx.client.imps.wake({ name: 'dev' });

    const ended = await Promise.race([
      waking.then(() => 'woke'),
      killer.stopped.then(() => 'killed'),
    ]);

    invariant(
      ended === 'killed',
      'the wake ran to its end before a kill cut it where the row needs',
    );

    const [wake] = await readOperationsOfKind(ctx.db, WAKE_KIND);

    const steps = new Map(wake?.steps.map((step) => [step.name, step.state]));

    if (!row.isCut(steps, ctx.fake.loads.length)) {
      continue;
    }

    const imp = await readImpByName(ctx.db, 'dev');

    invariant(imp && wake);

    const changes = {
      release: async () => {
        const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

        invariant(lease);

        await ctx.imps.guestNetwork.releaseSlot(lease);
      },
      'forget-lease-id': async () => {
        const { leaseId: _, ...stored } = WakeParamsSchema.parse(wake.params);

        await seedOperationParams(ctx.db, wake.id, stored);
      },

      // a container restart takes the host taps with it
      'clear-taps': () => {
        ctx.taps.length = 0;

        return Promise.resolve();
      },

      // the imp's own tap cannot be made, and the other imp's can
      'fail-taps': async () => {
        const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

        invariant(lease);

        ctx.taps.length = 0;
        ctx.tapFailure.only = pickGuestNic(lease).tap;
      },
    };

    await changes[row.change]();
    await ctx.restartImpd();

    const [recovered] = await readOperationsOfKind(ctx.db, WAKE_KIND);
    const after = await readImpByName(ctx.db, 'dev');
    const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(imp.id));

    const memoryParts =
      tagged === undefined
        ? []
        : await Promise.all(
            (['vmstate', 'mem'] as const).map((part) =>
              ctx.storage.openPart(tagged.storageKey, part),
            ),
          );

    const nics = await readAttachedNics(ctx);
    const imps = await listImps(ctx.db);

    const holders = imps.filter((held) => held.vmId !== null);

    outcome.push({
      operation: recovered?.state ?? 'missing',
      state: after?.state ?? 'missing',
      vms: ctx.fake.alive.size,
      vmHolders: holders.map((held) => held.name),
      hasMemory: memoryParts.length > 0 && memoryParts.every((part) => existsSync(part)),
      resumed: ctx.fake.usedSnapshots.size,
      isOnOwnLease: nics.every(
        (nic) =>
          nic.observed !== null &&
          nic.leased !== null &&
          (nic.observed.netns !== null) === (row.netns === 'true') &&
          nic.observed.netns === nic.leased.netns &&
          nic.observed.tap === nic.leased.tap,
      ),
    });
  }

  // a wake that failed on its lease leaves no VM of its own, and keeps its memory while its tag
  // stands; the one VM that lives is the other imp's
  expect(outcome).toStrictEqual([
    {
      ...row.expected,
      vmHolders: row.expected.vms === 1 ? ['other'] : ['dev', 'other'],
      isOnOwnLease: true,
    },
  ]);
});

test.each(['before-commit', 'after-commit'] as const)(
  'it leaves every imp running with its VM or asleep with whole memory, and rolls back only a sleep cut in its memory write, wherever impd dies %s',
  async (moment) => {
    const outcomes: {
      stopAt: number;
      state: string;
      vms: number;
      isMetaWhole: boolean;
      groups: number;
      cutStep: string | undefined;
      broken: string[];
    }[] = [];

    await using baselineStack = new AsyncDisposableStack();

    const baseline = buildOperationKiller({ stopAt: Number.MAX_SAFE_INTEGER, moment });

    const baselineCtx = await startTestImpd(baselineStack, {
      env: readImpEnv(),
      frozenClockMs: Date.UTC(2026, 0, 1),
      wrapDatabase: baseline.wrap,
    });

    await baselineCtx.createTestImage('ubuntu');

    await createReadyImp(baselineCtx.client, { name: 'dev' });

    const setupWrites = baseline.countWrites();

    for (let stopAt = setupWrites + 1; ; stopAt += 1) {
      invariant(stopAt < setupWrites + 60, 'the sleep never ran to its end');

      await using stack = new AsyncDisposableStack();

      const killer = buildOperationKiller({ stopAt, moment });

      const ctx = await startTestImpd(stack, {
        env: readImpEnv(),
        frozenClockMs: Date.UTC(2026, 0, 1),
        wrapDatabase: killer.wrap,
      });

      await ctx.createTestImage('ubuntu');

      await createReadyImp(ctx.client, { name: 'dev' });

      const sleeping = ctx.client.imps.sleep({ name: 'dev' });

      const ended = await Promise.race([
        sleeping.then(() => 'slept'),
        killer.stopped.then(() => 'killed'),
      ]);

      if (ended === 'slept') {
        break;
      }

      const [sleep] = await readOperationsOfKind(ctx.db, SLEEP_KIND);

      const cut = sleep?.steps.find((step) => step.state === 'running' || step.state === 'queued');

      await ctx.restartImpd();

      const imp = await readImpByName(ctx.db, 'dev');

      invariant(imp);

      const paths = buildImpPaths(ctx.dataDir, imp.id);

      outcomes.push({
        stopAt,
        state: imp.state,
        vms: ctx.fake.alive.size,
        isMetaWhole: (await readSleepMeta(ctx.db, paths.impId)) !== null,
        groups: readGroupRecord(buildImpVmPaths(paths)) === null ? 0 : 1,
        cutStep: cut?.state === 'running' ? cut.name : undefined,
        broken: await readBrokenInvariants(ctx, true),
      });
    }

    expect(outcomes).toSatisfyAll((outcome: (typeof outcomes)[number]) =>
      outcome.state === 'running'
        ? outcome.vms === 1 && outcome.groups === 1
        : outcome.state === 'sleeping' &&
          outcome.vms === 0 &&
          outcome.isMetaWhole &&
          outcome.groups === 0,
    );

    // every imp has one process group or none, and no staging outlives its sleep
    expect(outcomes.flatMap((outcome) => outcome.broken)).toBeEmpty();

    // a sleep cut in its memory write rolls back, and one cut in any other step finishes
    expect(outcomes.filter((outcome) => outcome.cutStep === 'writeMemory')).toSatisfyAll(
      (outcome: (typeof outcomes)[number]) => outcome.state === 'running',
    );

    expect(
      outcomes.filter(
        (outcome) => outcome.cutStep !== undefined && outcome.cutStep !== 'writeMemory',
      ),
    ).toSatisfyAll((outcome: (typeof outcomes)[number]) => outcome.state === 'sleeping');

    expect(outcomes.map((outcome) => outcome.cutStep)).toIncludeAllMembers([
      'checkMemory',
      'copyMemoryBase',
      'pause',
      'writeMemory',
      'stop',
      'commitMemory',
      'removeGroup',
    ]);

    expect(outcomes.map((outcome) => outcome.state)).toIncludeAllMembers(['running', 'sleeping']);
  },
);

test('it serves a broker connection from the address of an open lease, with namespaces off', async () => {
  const ctx = await setupTest({ env: { ...readImpEnv(), IMP_SUBNET: '127.0.0.0/16' } });

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startStubBrokerGuestSocket(stack, {
    port: ctx.config.brokerPort,
    address: '127.0.0.2',
  });

  guest.write('GET / HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toContain('405 Method Not Allowed');
});

test('it closes a broker connection from the address of an imp whose lease is gone, with namespaces off', async () => {
  const ctx = await setupTest({ env: { ...readImpEnv(), IMP_SUBNET: '127.0.0.0/16' } });

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

  invariant(lease);

  // the imp keeps its row and its slot, and its lease goes
  await ctx.imps.guestNetwork.releaseSlot(lease);

  const guest = await startStubBrokerGuestSocket(stack, {
    port: ctx.config.brokerPort,
    address: '127.0.0.2',
  });

  guest.write('GET / HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test('it answers a resolver query from the address of an open lease, with namespaces off', async () => {
  const ctx = await setupTest({ env: { ...readImpEnv(), IMP_SUBNET: '127.0.0.0/16' } });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const length = Buffer.alloc(2);
  const answered = Promise.withResolvers<Buffer>();

  length.writeUInt16BE(query.byteLength, 0);

  const socket = connect(
    { host: '127.0.0.1', port: ctx.config.egressDnsPort, localAddress: '127.0.0.2' },
    () => {
      socket.write(length);
      socket.write(query);
    },
  );

  onTestFinished(() => {
    socket.destroy();
  });

  socket.once('data', (chunk: Buffer) => {
    answered.resolve(chunk);
  });

  const received = await answered.promise;

  expect(received.readUInt16BE(2)).toBe(7);
});

test('it answers no resolver query from the address of an imp whose lease is gone, with namespaces off', async () => {
  const ctx = await setupTest({ env: { ...readImpEnv(), IMP_SUBNET: '127.0.0.0/16' } });

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(imp);

  const lease = await ctx.imps.guestNetwork.readImpLease(imp.id);

  invariant(lease);

  // the imp keeps its row and its slot, and its lease goes
  await ctx.imps.guestNetwork.releaseSlot(lease);

  const query = buildMockDnsQuery({ name: 'github.com', type: 'A', id: 7 });
  const length = Buffer.alloc(2);
  const chunks: Buffer[] = [];
  const closed = Promise.withResolvers<void>();

  length.writeUInt16BE(query.byteLength, 0);

  const socket = connect(
    { host: '127.0.0.1', port: ctx.config.egressDnsPort, localAddress: '127.0.0.2' },
    () => {
      socket.write(length);
      socket.write(query);
    },
  );

  onTestFinished(() => {
    socket.destroy();
  });

  // the resolver closes the socket before the query is written
  socket.on('error', () => {});

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  socket.once('close', () => {
    closed.resolve();
  });

  await closed.promise;

  expect(Buffer.concat(chunks)).toHaveLength(0);
});

test('it stamps the API audit entry of a call with the clock it was given', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const created = await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 10, null);

    return calls.find((call) => call.procedure === 'imps.create') ?? null;
  });

  invariant(created);

  expect(created.at).toStrictEqual(new Date(Date.UTC(2026, 0, 1)));
});

test('it stamps a new token with the clock it was given', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  expect(made.token.createdAt).toStrictEqual(new Date(Date.UTC(2026, 0, 1)));
});

test('it reports SSH_OFF and serves health when the SSH directory is a file', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-ssh-unavailable-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const sshPath = join(dataDir, 'ssh');
  const port = claimFreePorts(1).take();

  await writeFile(sshPath, 'leave this file in place');

  const ctx = await setupTest({ dataDir, env: { IMP_SSH_PORT: String(port) } });
  const response = await fetch(new URL('/health', ctx.url));

  expect({ status: response.status, health: await response.json() }).toStrictEqual({
    status: 200,
    health: {
      status: 'ok',
      ready: true,
      warnings: [expect.stringMatching(/^SSH_OFF: .*EEXIST.*ssh/v)],
    },
  });
});

test('it serves health with SSH disabled when the SSH directory is a file', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-ssh-disabled-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  await writeFile(join(dataDir, 'ssh'), 'leave this file in place');

  const ctx = await setupTest({ dataDir, env: { IMP_SSH_PORT: '0' } });
  const response = await fetch(new URL('/health', ctx.url));

  expect({ status: response.status, health: await response.json() }).toStrictEqual({
    status: 200,
    health: { status: 'ok', ready: true, warnings: [] },
  });
});

test('it runs on without SSH when its port is taken and reports why', async () => {
  const port = claimFreePorts(1).take();

  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port,
    socket: { data: () => {} },
  });

  onTestFinished(() => {
    listener.stop();
  });

  const ctx = await setupTest({ env: { IMP_SSH_PORT: String(port) } });
  const response = await fetch(new URL('/health', ctx.url));

  const collision = new RegExp(`^SSH_OFF: not started on :${String(port)}: .*EADDRINUSE`, 'v');

  expect({ status: response.status, health: await response.json() }).toStrictEqual({
    status: 200,
    health: {
      status: 'ok',
      ready: true,
      warnings: [expect.stringMatching(collision)],
    },
  });
});

test('it refuses a bad service file before it touches an imp, and names the variable', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const origin = 'http://127.0.0.1:7071';

  const seeded = await seedServiceFiles(stack, `${origin}/mcp`, [
    { name: 'wringer-ro', scopes: ['read'], imps: ['wringer-*'] },
  ]);

  await Bun.write(seeded.files.clientsFile, 'not json');

  const steps: string[] = [];

  const starting = setupTest({
    env: {
      IMP_MCP_PUBLIC_URL: origin,
      IMP_MCP_SERVICE_TOKEN_FILE: seeded.files.tokenFile,
      IMP_MCP_SERVICE_CLIENTS_FILE: seeded.files.clientsFile,
    },
    boundaries: {
      onStartupStep: (step) => {
        steps.push(step);
      },
    },
  });

  await expect(starting).rejects.toThrow('IMP_MCP_SERVICE_CLIENTS_FILE');

  expect(steps).toStrictEqual(['build', 'check-list']);
});

test('it treats a service token as expired once the clock passes its expiry', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());
  onTestFinished(ports.release);

  const origin = 'http://127.0.0.1:7071';

  const seeded = await seedServiceFiles(stack, `${origin}/mcp`, [
    { name: 'wringer-ro', scopes: ['read'], imps: ['wringer-*'] },
  ]);

  const ctx = await setupTest({
    env: {
      IMP_MCP_PUBLIC_URL: origin,
      IMP_MCP_PUBLIC_PORT: String(ports.take()),
      IMP_MCP_SERVICE_TOKEN_FILE: seeded.files.tokenFile,
      IMP_MCP_SERVICE_CLIENTS_FILE: seeded.files.clientsFile,
    },
  });

  const server = ctx.oauth.server;

  invariant(server);

  const token = await readServiceToken(server, 'wringer-ro', seeded.findSecret('wringer-ro'));

  invariant(token.accessToken !== null);

  const before = await server.verify(token.accessToken);

  ctx.advance(7 * 86_400_000);

  const after = await server.verify(token.accessToken);

  expect(before).not.toBeNull();
  expect(after).toBeNull();
});

test('it parks work of a kind it does not know, keeps its xfs stage and starts everything else', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'fern' });
  await createReadyImp(ctx.client, { name: 'birch' });

  const fern = await readImpByName(ctx.db, 'fern');
  const birch = await readImpByName(ctx.db, 'birch');

  invariant(fern !== undefined && birch !== undefined);

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: { cut: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: fern.id,
        parentId: null,
        retryKey: 'shelf-1',
        now: ctx.now(),
      },
      buildTimeSortedIds(),
    ),
  );

  invariant(queued.kind === 'queued');

  const id = queued.operationId;
  const stage = `op-${id}`;
  const disk = join(ctx.dataDir, 'staging', stage, 'disk.ext4');

  await Bun.write(disk, 'replacement');

  const before = await readOperation(ctx.db, id);

  ctx.fake.alive.delete(getStubPid(ctx.fake, fern));
  ctx.fake.alive.delete(getStubPid(ctx.fake, birch));

  await ctx.restartImpd();

  const started = await ctx.restartImpd();
  const after = await readOperation(ctx.db, id);
  const parked = await readImpByName(ctx.db, 'fern');
  const repaired = await readImpByName(ctx.db, 'birch');
  const content = await Bun.file(disk).text();

  expect(content).toBe('replacement');
  expect(after).toStrictEqual(before);
  expect(parked?.state).toBe('running');
  expect(repaired?.state).toBe('stopped');

  const response = await started.api.app.handle(new Request('http://impd.test/health'));
  const health: unknown = await response.json();

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [
      'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
    ],
  });
});

test('it parks work of a kind it does not know, keeps its zfs stage and starts everything else', async () => {
  const root = 'tank/imp';

  const dataDir = await mkdtemp(join(tmpdir(), 'parked-stage-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const zfs = buildStubZfs({ root, rootDir: dataDir });

  const ctx = await setupTest({
    dataDir,

    createStorage: () =>
      createZfsBackend({
        dataDir,
        root,
        run: zfs.run,
        streams: zfs.streams,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
      }),
  });

  await seedLegacyZfsImage({ root, dataDir, run: zfs.run }, 'sha256:ubuntu', async (directory) => {
    await writeFile(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'fern' });
  await createReadyImp(ctx.client, { name: 'birch' });

  const fern = await readImpByName(ctx.db, 'fern');
  const birch = await readImpByName(ctx.db, 'birch');

  invariant(fern !== undefined && birch !== undefined);

  const shelf = defineOperation({
    kind: 'shelf.build',
    parseParams: () => ({ label: 'oak' }),
    steps: { cut: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
  });

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      shelf,
      {
        params: { label: 'oak' },
        principal: 'owner',
        targetId: fern.id,
        parentId: null,
        retryKey: 'shelf-1',
        now: ctx.now(),
      },
      buildTimeSortedIds(),
    ),
  );

  invariant(queued.kind === 'queued');

  const id = queued.operationId;
  const stage = `op-${id}`;
  const dataset = `${root}/staging/${stage}`;

  await runChecked(['zfs', 'create', dataset], {}, zfs.run);

  const before = await readOperation(ctx.db, id);

  ctx.fake.alive.delete(getStubPid(ctx.fake, fern));
  ctx.fake.alive.delete(getStubPid(ctx.fake, birch));

  await ctx.restartImpd();

  const started = await ctx.restartImpd();
  const after = await readOperation(ctx.db, id);
  const parked = await readImpByName(ctx.db, 'fern');
  const repaired = await readImpByName(ctx.db, 'birch');

  expect(zfs.listDatasets()).toContain(dataset);
  expect(after).toStrictEqual(before);
  expect(parked?.state).toBe('running');
  expect(repaired?.state).toBe('stopped');

  const response = await started.api.app.handle(new Request('http://impd.test/health'));
  const health: unknown = await response.json();

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [
      'WORK_PARKED: 1 operation is parked; `impz operations list` says why; remove the imp, or install a release that knows the work',
    ],
  });
});

test('it retries a parked undo at the next minute when the imp is idle', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'fern' });

  await ctx.client.imps.sleep({ name: 'fern' });

  ctx.fake.queue('wake', 'fail');
  ctx.fake.queue('wakeKill', 'fail');

  await expect(ctx.client.imps.wake({ name: 'fern' })).rejects.toMatchObject({ code: 'PARKED' });

  const survivor = await readImpByName(ctx.db, 'fern');

  invariant(survivor);

  const [parked] = ctx.impd.governed.operations.listParked();

  invariant(parked);

  ctx.fake.alive.delete(getStubPid(ctx.fake, survivor));
  ctx.advance(60_000);

  await waitFor(async () => {
    const ended = await readOperation(ctx.db, parked.id);

    expect(ended?.state).toBe('failed');
  });

  expect(ctx.impd.governed.operations.listParked()).toStrictEqual([]);
});

test('it leaves API and broker ports free until the open phase', async () => {
  const ports = claimFreePorts(2);
  const api = ports.take();
  const broker = ports.take();
  const observed: string[] = [];

  const ctx = await setupTest({
    env: { IMP_API_PORT: String(api), IMP_BROKER_PORT: String(broker) },
    boundaries: {
      onStartupStep: (name) => {
        const first = Bun.listen({ hostname: '127.0.0.1', port: api, socket: { data: () => {} } });

        first.stop(true);

        const second = Bun.listen({
          hostname: '127.0.0.1',
          port: broker,
          socket: { data: () => {} },
        });

        second.stop(true);
        observed.push(name);
      },
    },
  });

  expect({ observed, started: ctx.impd.isStarted() }).toStrictEqual({
    observed: [
      'build',
      'check-list',
      'disks',
      'beforeImps',
      'networks',
      'cut-work',
      'match',
      'long-work',
      'claims',
      'afterImps',
      'open',
    ],
    started: true,
  });
});

test('it lets a sleep that outlives the stop write its final record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'orchard' });

  const gate = ctx.fake.hold('sleep');

  onTestFinished(gate.release);

  const timer = createFakeClock();
  const closing = ctx.impd.shutdown({ sleepImps: true, timer });

  await gate.reached;

  timer.advance(100_000);

  const ended = await closing;

  gate.release();

  await ctx.imps.waitForLifecycle();

  const after = await readImpByName(ctx.db, 'orchard');

  expect({
    done: ended.isDone,
    sleep: ended.steps.find((step) => step.step === 'sleep')?.outcome,
    work: ended.steps.some((step) => step.step === 'operations'),
    state: after?.state,
  }).toStrictEqual({ done: false, sleep: 'timed-out', work: false, state: 'sleeping' });
});

test('it drains a boot already in flight on a restart without putting its VM to sleep', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const gate = ctx.fake.hold('boot');

  onTestFinished(gate.release);

  const creating = ctx.imps.createImp({ name: 'garden' });

  await gate.reached;

  const closing = ctx.impd.shutdown({ sleepImps: false });

  await waitFor(() => {
    expect(ctx.impd.stopping.aborted).toBeTrue();
  });

  gate.release();

  const outcome = await Promise.all([creating, closing]);
  const after = await readImpByName(ctx.db, 'garden');

  expect({
    state: after?.state,
    done: outcome[1].isDone,
    started: ctx.impd.isStarted(),
  }).toStrictEqual({
    state: 'running',
    done: true,
    started: false,
  });
});

test('it reports a failed shutdown sleep rather than claiming all imps slept', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'pear' });

  const logs = captureImpdLogs();

  ctx.fake.queue('sleep', 'fail');

  const result = await ctx.impd.shutdown({ sleepImps: true });
  const [sleep] = await readOperationsOfKind(ctx.db, 'vm.sleep');
  const after = await readImpByName(ctx.db, 'pear');

  expect({
    done: result.isDone,
    outcome: result.steps.find((step) => step.step === 'sleep')?.outcome,
    announced: logs.some((line) => line.includes('every imp asleep')),
    work: sleep?.state,
    state: after?.state,
    vms: [...ctx.fake.alive].map((pid) => ctx.fake.readState(pid)),
  }).toStrictEqual({
    done: false,
    outcome: 'failed',
    announced: false,

    // the stop asked for this sleep, so it ends here and its guest goes on
    work: 'failed',
    state: 'running',
    vms: ['Running'],
  });
});

test('it goes on with a create whose boot fails once impd is stopping', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const gate = ctx.fake.hold('boot');

  onTestFinished(gate.release);

  const creating = toSettledResult(ctx.imps.createImp({ name: 'garden' }));

  await gate.reached;

  const closing = ctx.impd.shutdown({ sleepImps: false });

  await waitFor(() => {
    expect(ctx.impd.stopping.aborted).toBeTrue();
  });

  ctx.fake.queue('boot', 'fail');
  gate.release();

  await creating;
  await closing;

  const [cut] = await readOperationsOfKind(ctx.db, 'imp.new');

  await ctx.restartImpd();

  await waitFor(async () => {
    const [ended] = await readOperationsOfKind(ctx.db, 'imp.new');

    expect(ended?.state).toBe('succeeded');
  });

  const after = await readImpByName(ctx.db, 'garden');

  expect({ cut: cut?.state, state: after?.state, vms: ctx.fake.alive.size }).toStrictEqual({
    cut: 'running',
    state: 'running',
    vms: 1,
  });
});

test('it refuses a call that waits behind a restore that a stop of impd cuts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'garden' });

  await ctx.client.checkpoints.create({ name: 'garden', label: 'base' });

  const reached = Promise.withResolvers<void>();
  const swap = Promise.withResolvers<never>();

  spyOn(ctx.impd.disk, 'swapDisk').mockImplementation(() => {
    reached.resolve();

    return swap.promise;
  });

  const restoring = toSettledResult(
    ctx.client.checkpoints.restore({ name: 'garden', checkpoint: 'base' }),
  );

  await reached.promise;

  const work = mock(() => Promise.resolve());
  const waiting = toSettledResult(ctx.imps.withImp({ kind: 'name', name: 'garden' }, work));

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(imp.id)).toBe(2);
  });

  const closing = ctx.impd.shutdown({ sleepImps: false });

  await waitFor(() => {
    expect(ctx.impd.stopping.aborted).toBeTrue();
  });

  swap.reject(new Error('the swap was interrupted'));

  const waited = await waiting;

  await restoring;
  await closing;

  const [cut] = await readOperationsOfKind(ctx.db, 'imp.restore');

  await ctx.restartImpd();

  await waitFor(async () => {
    const [ended] = await readOperationsOfKind(ctx.db, 'imp.restore');

    expect(ended?.state).toBe('succeeded');
  });

  const after = await readImpByName(ctx.db, 'garden');

  expect({
    waited,
    calls: work.mock.calls.length,
    cut: cut?.state,
    state: after?.state,
  }).toStrictEqual({
    waited: {
      status: 'rejected',
      reason: expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
    },
    calls: 0,
    cut: 'running',
    state: 'running',
  });
});

test('it rejects a create whose input arrives after restart admission closes', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('ubuntu');

  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();

  const pending = ctx.impd.governed.creates.startCreate({
    params: { name: 'birch' },
    principal: { iss: 'host:garden', sub: 'token:root' },
    retryKey: null,
    readInput: async () => {
      reached.resolve();

      await gate.promise;

      return { name: 'birch', image };
    },
  });

  await reached.promise;

  await ctx.impd.stop({ sleepImps: false });

  gate.resolve();

  await expect(pending).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const rows = await listImps(ctx.db);

  expect(rows).toStrictEqual([]);
});

test('it releases the resolver UDP port after a failed TCP bind', async () => {
  const port = claimFreePorts(1).take();
  const occupied = Bun.listen({ hostname: '0.0.0.0', port, socket: { data: () => {} } });

  onTestFinished(() => {
    occupied.stop(true);
  });

  await expect(setupTest({ env: { IMP_EGRESS_DNS_PORT: String(port) } })).rejects.toThrow();

  const socket = await Bun.udpSocket({ hostname: '0.0.0.0', port });

  onTestFinished(() => {
    socket.close();
  });

  expect(socket.port).toBe(port);
});

test('it preserves the exported array of step outcomes on stop', async () => {
  const ctx = await setupTest();
  const steps = await ctx.impd.stop({ sleepImps: false });

  expect(steps).toContainEqual({ step: 'lifecycle', outcome: 'stopped' });
});
