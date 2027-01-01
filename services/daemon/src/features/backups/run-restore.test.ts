import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listImps, readImpByName } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import {
  createImage,
  listImages,
  readImageByName,
} from '../../services/images/storage/create-image';
import { writeImageName } from '../../services/images/storage/write-image-name';
import { buildMockBackupConfig } from '../../test-utils/imp-ops/build-mock-backup-config';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildStubRestic } from '../../test-utils/imp-ops/build-stub-restic';
import { createSampleRepository } from '../../test-utils/imp-ops/create-sample-repository';
import { listCheckpoints } from '../../test-utils/imp-ops/list-checkpoints';
import { runRestoreKillTrial } from '../../test-utils/imp-ops/run-restore-kill-trial';
import { seedLegacyCheckpoint } from '../../test-utils/imp-ops/seed-legacy-checkpoint';
import { writeLegacySnapshot } from '../../test-utils/imp-ops/write-legacy-snapshot';
import { runSql } from '../../test-utils/platform/run-sql';
import { listGrants } from '../../test-utils/secrets/list-grants';
import { revokeGrant } from '../../test-utils/secrets/revoke-grant';
import { seedGrant } from '../../test-utils/secrets/seed-grant';
import { buildBackupPaths, buildImpPaths } from '../../vm/storage/build-imp-paths';
import { BackupManifestSchema } from './backup-manifest';
import { createBackupService } from './create-backup-service';
import { LegacyManifestSchema } from './legacy-manifest';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const repoDir = mkdtempSync(join(tmpdir(), 'impd-restic-test-'));

  stack.defer(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  const source = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 9, 2) });

  // the replacement host, whose own start cleans up after a restore that a restart cut off
  const fresh = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 9, 3) });

  // the backups of the impd that runs now; call it again after a restart
  const openBackups = (host: TestImpd) => {
    const stub = buildStubRestic({ repoDir, now: () => new Date(host.now()) });

    // resolves once a restore waits on the hold, which never ends, as when a crash stops it there
    const hold = { reached: false };

    const park = (): Promise<never> => {
      hold.reached = true;

      return new Promise(() => {});
    };

    const backups = createBackupService({
      ...host.impd.backupWork,
      runCommand,
      dataDir: host.dataDir,
      backup: buildMockBackupConfig({ database: true }),
      db: host.db,
      openDatabase: openDatabaseFile,
      imps: host.imps,
      storage: host.storage,
      diskBudget: host.diskBudget,
      restic: stub.restic,
      now: host.now,
    });

    return { ...backups, stub, hold, park };
  };

  return {
    source,
    fresh,
    repoDir,
    openBackups,

    // two imps, `one` with a checkpoint and a grant, in one backup
    createBackup: async () => {
      await source.createTestImage('base');

      writeFileSync(join(source.dataDir, 'images', 'base', 'config.json'), '{}');

      const one = await source.imps.createImp({ name: 'one' });
      const two = await source.imps.createImp({ name: 'two' });

      await source.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

      await seedGrant(source, 'one', 'gh');
      await seedLegacyCheckpoint(source, buildMockNewCheckpoint({ id: 'cp-one', impId: one.id }));

      writeFileSync(buildImpPaths(source.dataDir, one.id).disk, 'disk of one');
      writeFileSync(buildImpPaths(source.dataDir, two.id).disk, 'disk of two');

      const run = await openBackups(source).runBackup();

      return { one, two, snapshotId: run.snapshotId };
    },

    // stops impd while a restore of every imp waits at the file it reads from `directory`
    cutOffRestore: async (directory: string, at?: Date) => {
      const backups = openBackups(fresh);

      backups.stub.state.onRestore = (path) =>
        path.startsWith(directory) ? backups.park() : Promise.resolve();

      ignoreRejection(backups.restoreBackup({ all: true, at }), 'the restore never settles');

      await waitFor(() => {
        expect(backups.hold.reached).toBe(true);
      });

      await fresh.restartImpd();
    },
    readHost: async () => {
      const imps = await listImps(fresh.db);

      const read = await Promise.all(
        imps.map(async (imp: ImpRecord) => {
          const checkpoints = await listCheckpoints(fresh.db, imp.id);
          const grants = await listGrants(fresh, imp.name);

          return {
            id: imp.id,
            name: imp.name,
            state: imp.state,
            disk: readFileSync(buildImpPaths(fresh.dataDir, imp.id).disk, 'utf8'),
            checkpoints: checkpoints.length,
            grants: grants.map((grant) => grant.secret),
          };
        }),
      );

      return read.toSorted((left, right) => left.name.localeCompare(right.name));
    },
    listRestoreFiles: () => {
      const directory = buildBackupPaths(fresh.dataDir).restoreDir;

      return existsSync(directory) ? readdirSync(directory) : [];
    },
  };
}

test('#restoreBackup finishes a restore of a version 1 backup that a restart cut off at the database copy, when it runs again', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  writeLegacySnapshot(join(ctx.repoDir, seeded.snapshotId));

  await ctx.cutOffRestore('database');

  const leftFiles = ctx.listRestoreFiles();

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  expect(leftFiles).toStrictEqual([]);

  expect({
    imps: result.imps.map((imp) => imp.name),
    failed: result.failed,
    database: result.database,
  }).toStrictEqual({
    imps: ['one', 'two'],
    failed: [],
    database: { tokens: [], secrets: ['gh'], skipped: [] },
  });
});

test.each<{ at: string; directory: string; back: string[] }>([
  { at: 'an image', directory: 'images', back: [] },
  { at: 'the first imp’s checkpoint', directory: 'imps/<one>/checkpoints', back: [] },
  { at: 'the first imp’s disk', directory: 'imps/<one>/disk', back: [] },
  { at: 'the second imp’s disk', directory: 'imps/<two>/disk', back: ['one'] },
])(
  '#restoreBackup finishes a restore of all imps that a restart cut off at $at, when it runs again',
  async (row) => {
    const ctx = await setupTest();
    const seeded = await ctx.createBackup();

    await ctx.cutOffRestore(
      row.directory.replace('<one>', seeded.one.id).replace('<two>', seeded.two.id),
    );

    const left = await ctx.readHost();

    const leftFiles = ctx.listRestoreFiles();

    const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });
    const host = await ctx.readHost();

    expect(left.map((imp) => imp.name)).toStrictEqual(row.back);
    expect(leftFiles).toStrictEqual([]);
    expect(result.skipped).toStrictEqual(row.back);
    expect(result.failed).toStrictEqual([]);

    expect(host).toStrictEqual([
      {
        id: seeded.one.id,
        name: 'one',
        state: 'stopped',
        disk: 'disk of one',
        checkpoints: 1,
        grants: ['gh'],
      },
      {
        id: seeded.two.id,
        name: 'two',
        state: 'stopped',
        disk: 'disk of two',
        checkpoints: 0,
        grants: [],
      },
    ]);
  },
);

test("it makes a restored imp's missing network, and leaves none when the restore is refused", async () => {
  const ctx = await setupTest();

  await ctx.createBackup();
  await ctx.source.client.networks.create({ name: 'lab' });
  await ctx.source.client.networks.join({ network: 'lab', name: 'one' });
  await ctx.openBackups(ctx.source).runBackup();

  await runSql(
    ctx.fresh.db,
    "CREATE TRIGGER refuse_member BEFORE INSERT ON network_members BEGIN SELECT RAISE(ABORT, 'no member'); END",
  );

  const backups = ctx.openBackups(ctx.fresh);

  await expect(backups.restoreBackup({ name: 'one' })).rejects.toThrow('no member');

  const refused = await ctx.fresh.client.networks.list();

  await runSql(ctx.fresh.db, 'DROP TRIGGER refuse_member');

  await backups.restoreBackup({ name: 'one' });

  const restored = await ctx.fresh.client.networks.list();

  expect(refused).toStrictEqual([]);

  expect(restored).toStrictEqual([
    { name: 'lab', imps: ['one'], createdAt: expect.toBeValidDate() },
  ]);
});

// Each release's own code wrote its sample. A manifest had no CPU limit or weight before rc.11.
test.each([
  { release: 'v9.0.0-rc', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.1', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.2', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.3', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.4', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.5', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.6', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.7', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.8', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.9', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.10', cpu: { limit: null, weight: 100 } },
  { release: 'v9.0.0-rc.11', cpu: { limit: 0.5, weight: 20 } },
  { release: 'v9.0.0-rc.12', cpu: { limit: 0.5, weight: 20 } },
  { release: 'v9.0.0-rc.13', cpu: { limit: 0.5, weight: 20 } },
  { release: 'v9.0.0-rc.14', cpu: { limit: 0.5, weight: 20 } },
  { release: 'v9.0.0-rc.15', cpu: { limit: 0.5, weight: 20 } },
  { release: 'v9.0.0-rc.16', cpu: { limit: 0.5, weight: 20 } },
])('#restoreBackup reads the backup written by $release', async (row) => {
  const ctx = await setupTest();

  await createSampleRepository({ release: row.release, repoDir: ctx.repoDir });

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });
  const host = await ctx.readHost();
  const imps = await listImps(ctx.fresh.db);
  const rowan = await ctx.fresh.client.imps.get({ name: 'rowan' });
  const [checkpoint] = await listCheckpoints(ctx.fresh.db, rowan.id);

  invariant(checkpoint);

  const checkpointDisk = await ctx.fresh.storage.openPart(checkpoint.storageKey, 'disk');
  const networks = await ctx.fresh.client.networks.list();
  const policy = await ctx.fresh.client.imps.policy({ name: 'rowan' });
  const hazel = await readImpByName(ctx.fresh.db, 'hazel');

  expect({
    failed: result.failed,
    skippedGrants: result.skippedGrants,
    database: result.database,
  }).toStrictEqual({
    failed: [],
    skippedGrants: [],
    database: { tokens: ['agent'], secrets: ['gh', 'npm'], skipped: [] },
  });

  expect(imps.map((imp) => [imp.name, imp.state, imp.imageName])).toStrictEqual([
    ['hazel', 'stopped', 'tools'],
    ['maple', 'stopped', 'base'],
    ['rowan', 'stopped', 'base'],
  ]);

  expect(host.map((imp) => [imp.name, imp.disk, imp.grants])).toStrictEqual([
    ['hazel', 'hazel, made from a template', []],
    ['maple', 'rootfs', ['npm']],
    ['rowan', 'rowan when the backup ran', ['gh']],
  ]);

  expect(rowan).toMatchObject({
    httpPort: 3000,
    memoryMib: 256,
    labels: { team: 'garden' },
    cpu: row.cpu,
  });

  expect(checkpoint).toMatchObject({
    label: 'before',
    createdAt: new Date('2026-09-01T00:00:00Z'),
    diskBytes: 32 * 1024 ** 3,
  });

  expect(readFileSync(checkpointDisk, 'utf8')).toBe('rowan when the checkpoint was made');

  expect(networks.map((network) => [network.name, network.imps])).toStrictEqual([
    ['lab', ['rowan']],
  ]);

  expect(policy).toMatchObject({ mode: 'box', allow: ['github.com', '*.npmjs.org'] });

  // the source's identity is still in a disk that never booted
  expect(hazel?.isIdentityResetPending).toBeTrue();
});

test('#restoreBackup says that no token or secret came back when the backup of an old release has no database copy', async () => {
  const ctx = await setupTest();

  await createSampleRepository({ release: 'v9.0.0-rc', repoDir: ctx.repoDir });

  const manifestPath = join(ctx.repoDir, 'v9.0.0-rc', 'manifest.json');
  const manifest = LegacyManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(manifestPath, JSON.stringify({ ...manifest, database: null }));
  rmSync(join(ctx.repoDir, 'v9.0.0-rc', 'database'), { recursive: true });

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['hazel', 'maple', 'rowan']);
  expect(result.skippedGrants.map((grant) => grant.secret)).toStrictEqual(['npm', 'gh']);

  expect(result.database).toStrictEqual({
    tokens: [],
    secrets: [],
    skipped: [
      {
        name: 'tokens and secrets',
        reason:
          'the backup holds none, because its host had IMP_BACKUP_DATABASE off; make each one again',
      },
    ],
  });
});

// The imp's row comes in the one commit that also has its checkpoint and grant.
test.each([
  ...Array.from({ length: 14 }, (_, index) => ({
    title: 'no imp and no files',
    point: 1 + index,
    left: { imp: null, files: [] },
  })),
  ...Array.from({ length: 11 }, (_, index) => ({
    title: 'the whole imp',
    point: 15 + index,
    left: {
      imp: { state: 'stopped' as const, grants: ['gh'], disk: 'rowan when the backup ran' },
      files: ['checkpoint' as const],
    },
  })),
])('#restoreBackup leaves $title when impd is killed at point $point', async (row) => {
  const trial = await runRestoreKillTrial({
    point: row.point,
    restore: (host, restic, name) =>
      createBackupService({
        ...host.impd.backupWork,
        runCommand,
        dataDir: host.dataDir,
        backup: buildMockBackupConfig(),
        db: host.db,
        openDatabase: openDatabaseFile,
        imps: host.impd.imps,
        restic,
        now: host.now,
      }).restoreBackup({ name }),
  });

  expect(trial).toStrictEqual({ killed: true, points: row.point, left: row.left });
});

test('#restoreBackup leaves an imp as it is when it has been used since the cut-off restore brought it back', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  await revokeGrant(ctx.fresh, 'one', 'gh');

  await ctx.fresh.imps.startImp({ kind: 'name', name: 'one' });

  writeFileSync(buildImpPaths(ctx.fresh.dataDir, seeded.one.id).disk, 'work done since');

  await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  const [one] = await ctx.readHost();

  expect(one).toStrictEqual({
    id: seeded.one.id,
    name: 'one',
    state: 'running',
    disk: 'work done since',
    checkpoints: 1,
    grants: [],
  });
});

test('#restoreBackup goes on with the backup a cut-off restore read when the host has backed itself up since', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  const backups = ctx.openBackups(ctx.fresh);

  await backups.runBackup();

  const result = await backups.restoreBackup({ all: true });

  expect(result.backup?.id).toBe(seeded.snapshotId);
  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['two']);
});

test('#restoreBackup reads the newest backup again once a cut-off restore is finished', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  const backups = ctx.openBackups(ctx.fresh);

  await backups.restoreBackup({ all: true });

  const newest = await backups.runBackup();
  const result = await backups.restoreBackup({ all: true, merge: true });

  expect(result.backup?.id).toBe(newest.snapshotId);
});

test('#restoreBackup refuses to finish a cut-off restore whose backup the repository no longer holds', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  writeFileSync(join(ctx.repoDir, 'snapshots.json'), '[]');

  await expect(ctx.openBackups(ctx.fresh).restoreBackup({ all: true })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.toInclude('choose another with --at'),
  });
});

test('#restoreBackup restores the other imps when one fails, and says why it failed', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = (path) =>
    path === `imps/${seeded.one.id}/disk`
      ? Promise.reject(new Error('Fatal: the bucket timed out'))
      : Promise.resolve();

  const result = await backups.restoreBackup({ all: true });

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['two']);
  expect(result.failed).toStrictEqual([{ imp: 'one', reason: 'Fatal: the bucket timed out' }]);
});

test('#restoreBackup restores the imp that failed when it runs again', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = (path) =>
    path === `imps/${seeded.one.id}/disk`
      ? Promise.reject(new Error('Fatal: the bucket timed out'))
      : Promise.resolve();

  await backups.restoreBackup({ all: true });

  backups.stub.state.onRestore = null;

  const result = await backups.restoreBackup({ all: true });

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['one']);
  expect(result.skipped).toStrictEqual(['two']);
  expect(result.failed).toStrictEqual([]);
});

test('#restoreBackup holds no files after a restore was refused', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();
  await ctx.fresh.createTestImage('base');

  const backups = ctx.openBackups(ctx.fresh);

  // another caller takes the name while the last file of `one` downloads
  backups.stub.state.onRestore = async (path) => {
    if (path.endsWith('/disk')) {
      await ctx.fresh.imps.createImp({ name: 'one' });
    }
  };

  const refused = await toSettledResult(backups.restoreBackup({ name: 'one' }));

  await ctx.fresh.impd.files.sweep({ isDryRun: false, removesUnknown: false, onlyTracked: true });

  const saved = await ctx.fresh.db
    .selectFrom('artifacts')
    .select('id')
    .where('kind', 'in', ['backup', 'checkpoint'])
    .execute();

  const imps = await listImps(ctx.fresh.db);

  expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
  expect({ saved, downloads: ctx.listRestoreFiles() }).toStrictEqual({ saved: [], downloads: [] });
  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['one', 'running']]);
});

test('#restoreBackup makes no imp when the write of its grant fails', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  await runSql(
    ctx.fresh.db,
    `CREATE TRIGGER fail_grant BEFORE INSERT ON grants
      BEGIN SELECT RAISE(ABORT, 'the grant write failed'); END`,
  );

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });
  const imps = await listImps(ctx.fresh.db);

  expect(result.failed).toStrictEqual([{ imp: 'one', reason: 'the grant write failed' }]);
  expect(imps.map((imp) => imp.name)).toStrictEqual(['two']);
});

test('#restoreBackup restores an imp without its image when another image takes the name during the download', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = async (path) => {
    if (path.endsWith('/disk')) {
      await ctx.fresh.images.removeImage('base');

      await createImage(ctx.fresh.db, {
        name: 'base',
        ref: 'base:2',
        digest: 'sha256:other',
        sizeBytes: 1,
      });
    }
  };

  await backups.restoreBackup({ name: 'one' });

  const imp = await readImpByName(ctx.fresh.db, 'one');
  const [restored] = await ctx.readHost();

  expect(imp).toMatchObject({ imageArtifactId: null, imageDigest: 'sha256:base' });
  expect(restored?.disk).toBe('disk of one');
});

test('#restoreBackup finds an imp that the newest backup skipped in an older one', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const holding = ctx.source.imps.withImp({ kind: 'name', name: 'one' }, () => release.promise);

  await waitFor(() => {
    expect(ctx.source.imps.isImpBusy(seeded.one.id)).toBeTrue();
  });

  const newest = await ctx.openBackups(ctx.source).runBackup();

  release.resolve();

  await holding;

  await ctx.openBackups(ctx.fresh).restoreBackup({ name: 'one' });

  const host = await ctx.readHost();

  expect(newest.skipped.map((imp) => imp.name)).toStrictEqual(['one']);
  expect(host.map((imp) => [imp.id, imp.disk])).toStrictEqual([[seeded.one.id, 'disk of one']]);
});

test('#restoreBackup gives a fork that never woke an identity of its own on another host', async () => {
  const ctx = await setupTest();

  await ctx.source.createTestImage('base');

  writeFileSync(join(ctx.source.dataDir, 'images', 'base', 'config.json'), '{}');

  // its disk still has the identity of the imp that it was forked from
  await ctx.source.imps.createImp({ name: 'fork', start: false, isIdentityResetPending: true });
  await ctx.openBackups(ctx.source).runBackup();
  await ctx.openBackups(ctx.fresh).restoreBackup({ name: 'fork' });

  const restored = await readImpByName(ctx.fresh.db, 'fork');

  await ctx.fresh.client.imps.start({ name: 'fork' });

  const started = await readImpByName(ctx.fresh.db, 'fork');

  expect([restored?.isIdentityResetPending, started?.isIdentityResetPending]).toStrictEqual([
    true,
    false,
  ]);
});

test('#restoreBackup that is cancelled keeps the imps that are back, and restores the rest when it runs again', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const controller = new AbortController();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = (path) => {
    if (path === `imps/${seeded.two.id}/disk`) {
      controller.abort(new Error('cancelled'));
    }

    return Promise.resolve();
  };

  const cut = backups.restoreBackup(
    { all: true },
    { requireLive: () => Promise.resolve(), signal: controller.signal },
  );

  await expect(cut).rejects.toThrow('cancelled');

  const kept = await listImps(ctx.fresh.db);
  const again = await backups.restoreBackup({ all: true });

  expect({
    kept: kept.map((imp) => imp.name),
    again: again.imps.map((imp) => imp.name),
    failed: again.failed,
  }).toStrictEqual({ kept: ['one'], again: ['two'], failed: [] });
});

test('#restoreBackup that is cancelled during the download of an image brings no secret back', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const controller = new AbortController();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = () => {
    controller.abort(new Error('cancelled'));

    return Promise.resolve();
  };

  const cut = backups.restoreBackup(
    { all: true },
    { requireLive: () => Promise.resolve(), signal: controller.signal },
  );

  await expect(cut).rejects.toThrow('cancelled');

  const secrets = await ctx.fresh.client.secrets.list();

  expect({ secrets, downloads: backups.stub.restores }).toStrictEqual({
    secrets: [],
    downloads: [expect.toStartWith('images/')],
  });
});

test('#restoreBackup restores every imp when an image fails, and says which image is not here', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const tools = await ctx.source.createTestImage('tools');

  writeFileSync(join(ctx.source.dataDir, 'images', 'tools', 'config.json'), '{}');

  await ctx.source.imps.createImp({ name: 'three', image: tools });
  await ctx.openBackups(ctx.source).runBackup();

  const backups = ctx.openBackups(ctx.fresh);

  backups.stub.state.onRestore = (path) =>
    path.startsWith('images') && path.includes('tools')
      ? Promise.reject(new Error('Fatal: a pack is damaged'))
      : Promise.resolve();

  const result = await backups.restoreBackup({ all: true });
  const imps = await listImps(ctx.fresh.db);

  expect(imps.map((imp) => [imp.name, imp.imageName])).toStrictEqual([
    ['one', 'base'],
    ['three', 'tools'],
    ['two', 'base'],
  ]);

  expect(result.failed).toStrictEqual([
    { imp: 'tools', reason: 'image tools: Fatal: a pack is damaged' },
  ]);
});

test('#restoreBackup brings two names of one image back as two, and each imp under its own', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const base = await readImageByName(ctx.source.db, 'base');

  invariant(base);

  await withImpTransaction(ctx.source.db, (trx, atMs) =>
    writeImageName(trx, base.id, 'base-copy', { ref: 'base:latest', atMs }),
  );

  await ctx.source.imps.createImp({ name: 'three', image: 'base-copy' });
  await ctx.openBackups(ctx.source).runBackup();
  await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  const images = await listImages(ctx.fresh.db);
  const imps = await listImps(ctx.fresh.db);

  expect(imps.map((imp) => [imp.name, imp.imageName])).toStrictEqual([
    ['one', 'base'],
    ['three', 'base-copy'],
    ['two', 'base'],
  ]);

  expect(images.map((image) => image.name).toSorted()).toStrictEqual(['base', 'base-copy']);
  expect(new Set(images.map((image) => image.id)).size).toBe(1);
});

test('#restoreBackup restores every imp when the backup holds no copy of one imp’s image', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const tools = await ctx.source.createTestImage('tools');

  writeFileSync(join(ctx.source.dataDir, 'images', 'tools', 'config.json'), '{}');

  await ctx.source.imps.createImp({ name: 'three', image: tools });

  const run = await ctx.openBackups(ctx.source).runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotId), (manifest) => ({
    ...manifest,
    images: manifest.images.filter((image) => image.digest !== tools.digest),
  }));

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['one', 'three', 'two']);

  expect(result.failed).toStrictEqual([
    { imp: 'image-tools', reason: 'image image-tools: the backup holds no copy of it' },
  ]);
});

test('#runBackup forgets old backups again after a merged restore of the newest one ends a restore that cannot finish', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const backups = ctx.openBackups(ctx.fresh);

  // the disk of `one` is damaged in the repository, so no rerun brings it back
  rmSync(join(ctx.repoDir, seeded.snapshotId, 'imps', seeded.one.id), { recursive: true });

  await backups.restoreBackup({ all: true });
  await backups.runBackup();
  await backups.restoreBackup({ all: true, merge: true, at: new Date(ctx.fresh.now()) });

  backups.stub.calls.length = 0;

  await backups.runBackup();

  expect(backups.stub.calls).toStrictEqual(['unlock', 'backup', 'forget']);
});

test('#restoreBackup goes on with the same backup when the time it names has passed a newer one since', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const at = new Date(Date.UTC(2026, 9, 4));

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`, at);

  const backups = ctx.openBackups(ctx.fresh);

  await backups.runBackup();

  const result = await backups.restoreBackup({ all: true, at });

  expect(result.backup?.id).toBe(seeded.snapshotId);
  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['two']);
});

test('#runBackup forgets old backups after a restore was refused for tokens that this impd cannot read', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const path = join(ctx.repoDir, seeded.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  const access = { value: { tokens: [], keys: [], limits: [] }, files: [] };

  writeFileSync(
    path,
    JSON.stringify({ ...manifest, hostParts: { ...manifest.hostParts, access } }),
  );

  const backups = ctx.openBackups(ctx.fresh);

  const refused = await toSettledResult(backups.restoreBackup({ all: true }));

  await backups.runBackup();

  expect(refused).toMatchObject({ reason: { code: 'PRECONDITION_FAILED' } });
  expect(backups.stub.calls).toContain('forget');
});

test('#runBackup forgets no backup while a restore of all imps is unfinished', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  const backups = ctx.openBackups(ctx.fresh);

  await backups.runBackup();

  expect(backups.stub.calls).toStrictEqual(['unlock', 'backup']);
});

test.each([
  {
    problem: 'unreadable',
    obstruct: (path: string) => {
      mkdirSync(path);
    },
  },
  {
    problem: 'invalid JSON',
    obstruct: (path: string) => {
      writeFileSync(path, '{');
    },
  },
])('#runBackup protects the interrupted restore point with $problem state', async (row) => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);

  const state = buildBackupPaths(ctx.fresh.dataDir).state;
  const saved = `${state}.saved`;

  renameSync(state, saved);

  row.obstruct(state);

  await ctx.fresh.restartImpd();

  const backups = ctx.openBackups(ctx.fresh);

  const run = await backups.runBackup();

  expect(backups.stub.calls).toStrictEqual(['unlock', 'backup']);

  await expect(backups.restoreBackup({ all: true })).rejects.toThrow('backup state');

  expect(backups.stub.calls).toStrictEqual(['unlock', 'backup']);

  const status = await backups.readStatus();

  rmSync(state, { recursive: true });
  renameSync(saved, state);

  const resumed = await backups.restoreBackup({ all: true });

  expect({
    points: status.points.map((point) => point.id).toSorted(),
    resumed: resumed.backup?.id,
    names: resumed.imps.map((imp) => imp.name),
  }).toStrictEqual({
    points: [seeded.snapshotId, run.snapshotId].toSorted(),
    resumed: seeded.snapshotId,
    names: ['two'],
  });
});

test('#restoreBackup restores one imp by name again after a restart cut that restore off', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const cut = ctx.openBackups(ctx.fresh);

  cut.stub.state.onRestore = (path) =>
    path === `imps/${seeded.two.id}/disk` ? cut.park() : Promise.resolve();

  ignoreRejection(cut.restoreBackup({ name: 'two' }), 'the restore never settles');

  await waitFor(() => {
    expect(cut.hold.reached).toBe(true);
  });

  await ctx.fresh.restartImpd();
  await ctx.openBackups(ctx.fresh).restoreBackup({ name: 'two' });

  const imps = await listImps(ctx.fresh.db);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['two', 'stopped']]);
});
