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
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { BackupManifestSchema } from '../../features/backups/backup-manifest';
import { createNetworkService } from '../../network/networks/network-service';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { listImps } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { buildMockBackupConfig } from '../../test-utils/imp-ops/build-mock-backup-config';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildStubRestic } from '../../test-utils/imp-ops/build-stub-restic';
import { seedLegacyCheckpoint } from '../../test-utils/imp-ops/seed-legacy-checkpoint';
import { buildBackupPaths, buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createBackupService } from './backup-service';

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
    const hold = { grants: false, removal: false, reached: false };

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
      imps: {
        ...host.imps,
        destroyImp: (...args) => (hold.removal ? park() : host.imps.destroyImp(...args)),
      },
      grants: {
        addGrant: (...args) => (hold.grants ? park() : host.broker.addGrant(...args)),
      },
      tokens: host.tokens,
      networks: createNetworkService({
        requireLiveCredential,
        now: Date.now,
        db: host.db,
        egress: host.egress,
        imps: host.imps,
      }),
      storage: host.storage,
      artifacts: host.artifacts,
      images: host.images,
      storageGate: host.storageGate,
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

      await source.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
      await source.broker.addGrant({ kind: 'name', name: 'one' }, 'gh');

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
          const grants = await fresh.broker.listGrants({ kind: 'resolved', imp });

          return {
            id: imp.id,
            name: imp.name,
            state: imp.state,
            disk: readFileSync(buildImpPaths(fresh.dataDir, imp.id).disk, 'utf8'),
            checkpoints: checkpoints.length,
            grants,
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

test.each<{ at: string; directory: string; back: string[] }>([
  { at: 'the database copy', directory: 'database', back: [] },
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

test('#restoreBackup restores an imp again when a restart cut its restore off before it had its grants', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const cut = ctx.openBackups(ctx.fresh);

  cut.hold.grants = true;

  ignoreRejection(cut.restoreBackup({ all: true }), 'the restore never settles');

  await waitFor(() => {
    expect(cut.hold.reached).toBe(true);
  });

  await ctx.fresh.restartImpd();
  await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  const host = await ctx.readHost();

  expect(host.map((imp) => [imp.name, imp.state, imp.grants])).toStrictEqual([
    ['one', 'stopped', ['gh']],
    ['two', 'stopped', []],
  ]);
});

test('#restoreBackup leaves an imp as it is when it has been used since the cut-off restore brought it back', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  await ctx.cutOffRestore(`imps/${seeded.two.id}/disk`);
  await ctx.fresh.broker.removeGrant({ kind: 'name', name: 'one' }, 'gh');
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

test('#restoreBackup restores the imps whose image it has when another image fails', async () => {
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

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['one', 'two']);

  expect(result.failed).toStrictEqual([
    { imp: 'three', reason: 'image tools: Fatal: a pack is damaged' },
  ]);
});

test('#restoreBackup restores the other imps when the backup holds no copy of one imp’s image', async () => {
  const ctx = await setupTest();

  await ctx.createBackup();

  const tools = await ctx.source.createTestImage('tools');

  writeFileSync(join(ctx.source.dataDir, 'images', 'tools', 'config.json'), '{}');

  await ctx.source.imps.createImp({ name: 'three', image: tools });

  const run = await ctx.openBackups(ctx.source).runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      images: manifest.images.filter((image) => image.digest !== tools.digest),
    }),
  );

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ all: true });

  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['one', 'two']);
  expect(result.failed?.map((left) => left.imp)).toStrictEqual(['three']);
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

test('#removeCutOffRestore removes a partly restored imp at its start when it stopped after the restore failed', async () => {
  const ctx = await setupTest();
  const seeded = await ctx.createBackup();

  const cut = ctx.openBackups(ctx.fresh);

  cut.hold.removal = true;

  cut.stub.state.onRestore = (path) =>
    path === `imps/${seeded.one.id}/disk`
      ? Promise.reject(new Error('Fatal: the bucket timed out'))
      : Promise.resolve();

  ignoreRejection(cut.restoreBackup({ all: true }), 'the restore never settles');

  await waitFor(() => {
    expect(cut.hold.reached).toBe(true);
  });

  await ctx.fresh.restartImpd();

  const left = await listImps(ctx.fresh.db);

  expect(left).toStrictEqual([]);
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

  const result = await ctx.openBackups(ctx.fresh).restoreBackup({ name: 'two' });

  expect(result.imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['two', 'stopped']]);
});
