import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { runCommand } from '@impz/process-bun';
import { network as testNetwork } from '@impz/shared/test-utils/network';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeGitHub } from '@zgeoff/testing/github';
import invariant from 'tiny-invariant';
import { toRefusalError } from '../../api/to-refusal-error';
import { toImpDefinition } from '../../core/definition/to-imp-definition';
import { createDiskBudget } from '../../core/files/disk-budget';
import { listImps, readImpByName } from '../../core/rows/list-imps';
import { readImpByRef } from '../../core/rows/read-imp-by-ref';
import type { ImpID } from '../../core/tables/types';
import { readStoredImp } from '../../core/write-imp/read-stored-imp';
import { readImageByName } from '../../impd/images/create-image';
import { readRestoredImage } from '../../impd/read-restored-image';
import { REGISTERED_MIGRATIONS } from '../../impd/registered-migrations';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { runMigrationsTo } from '../../platform/db/run-migrations';
import { readDatabaseBytes } from '../../platform/db/write-database-copy';
import { buildCredentialGoneRefusal } from '../../services/access/build-credential-gone-refusal';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { withNamedImp } from '../../test-utils/core/with-named-imp';
import { buildMockBackupConfig } from '../../test-utils/features/build-mock-backup-config';
import { buildMockNewCheckpoint } from '../../test-utils/features/build-mock-new-checkpoint';
import { buildStubRestic } from '../../test-utils/features/build-stub-restic';
import { listCheckpoints } from '../../test-utils/features/list-checkpoints';
import { seedLegacyCheckpoint } from '../../test-utils/features/seed-legacy-checkpoint';
import { writeLegacySnapshot } from '../../test-utils/features/write-legacy-snapshot';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestCatalog } from '../../test-utils/platform/create-test-catalog';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { readImageLastUsed } from '../../test-utils/platform/read-image-last-used';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedArtifactGone } from '../../test-utils/platform/seed-artifact-gone';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import { seedImageLastUsed } from '../../test-utils/platform/seed-image-last-used';
import { seedImageName } from '../../test-utils/platform/seed-image-name';
import { updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { createToken } from '../../test-utils/services/create-token';
import { listGrants } from '../../test-utils/services/list-grants';
import { readStoredSecret } from '../../test-utils/services/read-stored-secret';
import { revokeGrant } from '../../test-utils/services/revoke-grant';
import { seedGrant } from '../../test-utils/services/seed-grant';
import { seedUncheckedGrant } from '../../test-utils/services/seed-unchecked-grant';
import { buildStubStoragePressure } from '../../test-utils/vm/build-stub-storage-pressure';
import { readArtifacts } from '../../test-utils/vm/read-artifacts';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { seedLegacyImageFiles } from '../../test-utils/vm/seed-legacy-image-files';
import { BACKUP_TREE, buildBackupPaths, buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createTestExposureStore } from '../public-exposure/test-utils/create-test-exposure-store';
import { seedImpExposure } from '../public-exposure/test-utils/seed-imp-exposure';
import { BackupManifestSchema } from './backup-manifest';
import { createBackupService } from './create-backup-service';
import { parseBackupManifest } from './parse-backup-manifest';
import { ResticError } from './restic';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const repoDir = mkdtempSync(join(tmpdir(), 'impd-restic-test-'));

  stack.defer(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  const freezes: string[] = [];

  const freezer = {
    freeze: () => {
      freezes.push('freeze');

      return Promise.resolve();
    },
    thaw: () => {
      freezes.push('thaw');

      return Promise.resolve();
    },
  };

  const host = await startTestImpd(stack, {
    ...options,
    frozenClockMs: Date.UTC(2026, 9, 2),
    createStorage: (dataDir) =>
      createXfsBackend({
        run: runCommand,
        now: Date.now,
        dataDir,
        cloneFile: (source, target) => copyFile(source, target),
      }),
    env: { ...readImpEnv(), IMP_IDENTITY_ISSUER: 'imp-host-a' },
    boundaries: { ...options.boundaries, freezer },
  });

  const github = createFakeGitHub();

  testNetwork.use(...github.handlers);

  const restic = buildStubRestic({ repoDir, now: () => new Date(host.now()) });
  const backupLogs = captureImpdLogs();

  const createBackupDeps = (): Omit<Parameters<typeof createBackupService>[0], 'backup'> => ({
    ...host.impd.backupWork,
    runCommand,
    storage: host.storage,
    diskBudget: host.diskBudget,
    restic: restic.restic,
    now: host.now,
  });

  const deps = createBackupDeps();

  return Object.assign(host, {
    stack,
    github,
    repoDir,
    restic,
    freezes,
    freezer,
    backupLogs,
    deps,
    createBackupDeps,
    createScopedApp: async () => {
      const backups = createBackupService({ ...deps, backup: buildMockBackupConfig() });
      const app = github.apps.seed({ clientID: 'Iv1.fakeclient' });

      await host.createTestImage('base');

      writeFileSync(join(host.dataDir, 'images', 'base', 'config.json'), '{}');

      await host.imps.createImp({ name: 'dev' });

      const addApp = (clientID: string, flags: { replace?: true; rebind?: true } = {}) =>
        host.secrets.addSecret({
          name: 'app',
          kind: 'github-app',
          value: app.privateKey,
          githubApp: {
            clientID,
            permissions: { contents: 'read', issues: 'write' },
          },
          ...flags,
        });

      await addApp('Iv1.fakeclient');

      await seedGrant(host, 'dev', 'app', {
        filter: { methods: ['GET'] },
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      });

      return { backups, app, addApp };
    },
  });
}

test('#runBackup freezes a running imp and copies stopped and sleeping imps as they are', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.createImp({ name: 'idle' });

  await withNamedImp(ctx.db, 'idle', ctx.imps.stopImp);

  await ctx.imps.createImp({ name: 'napping' });

  await withNamedImp(ctx.db, 'napping', ctx.imps.sleepImp);

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(ctx.freezes).toStrictEqual(['freeze', 'thaw']);
  expect(run.imps).toStrictEqual(['dev', 'idle', 'napping']);
  expect(run.skipped).toStrictEqual([]);

  expect(manifest.imps.map((imp) => [imp.state, imp.isSynced])).toStrictEqual([
    ['running', true],
    ['stopped', true],
    ['sleeping', false],
  ]);
});

test('#runBackup captures the current disk without archiving the watchdog diagnostic', async () => {
  updateEnv('IMP_WATCHDOG_ACTION', 'snapshot');
  updateEnv('IMP_WATCHDOG_TIMEOUT_S', '10');

  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'dev' });

  const dev = await readImpByName(ctx.db, 'dev');

  const watchdog = ctx.impd.watchdog;

  invariant(dev && watchdog);

  const disk = ctx.storage.resolveImpPaths(dev.id).disk;

  await Bun.write(disk, 'disk at the watchdog restart');

  watchdog.follow({ ...dev, vmID: dev.vmId }, { kind: 'silent' });
  ctx.advance(11_000);
  ctx.fake.queue('agentReady', 'fail', 'fail');
  watchdog.follow({ ...dev, vmID: dev.vmId }, { kind: 'silent' });

  await watchdog.settle();

  const stored = await readArtifacts(ctx.db);

  const keptDisk = stored.find((artifact) => artifact.kind === 'watchdog');
  const keptMemory = stored.find((artifact) => artifact.kind === 'sleep');

  // without both, the backup has nothing to leave out
  invariant(keptDisk && keptMemory);

  await Bun.write(disk, 'disk at the backup');

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);
  const manifest = readFileSync(join(snapshotDir, BACKUP_TREE.manifest), 'utf8');
  const archivedDisk = BACKUP_TREE.buildDisk(dev.id);
  const archived = [...new Bun.Glob('**').scanSync({ cwd: snapshotDir, dot: true })];

  expect(archived).toIncludeSameMembers([
    BACKUP_TREE.manifest,
    archivedDisk,
    'images/base/rootfs.ext4',
  ]);

  expect(manifest).not.toInclude(keptDisk.id);
  expect(manifest).not.toInclude(keptMemory.id);

  const keptDiskPath = await ctx.storage.openPart(keptDisk.storageKey, 'disk');

  expect({
    archivedDisk: readFileSync(join(snapshotDir, archivedDisk), 'utf8'),
    keptDisk: readFileSync(keptDiskPath, 'utf8'),
    keptMemory: await ctx.storage.readPartState(keptMemory.storageKey, 'mem'),
  }).toStrictEqual({
    archivedDisk: 'disk at the backup',
    keptDisk: 'disk at the watchdog restart',
    keptMemory: 'present',
  });
});

test('#runBackup records the time of impd’s clock in its manifest and its last run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const at = ctx.now();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  const status = await backups.readStatus();

  expect({
    copiedAtMs: manifest.imps.map((imp) => imp.disk.createdAtMs),
    lastRunAt: status.lastRunAt,
  }).toStrictEqual({ copiedAtMs: [at], lastRunAt: new Date(at) });
});

test('#runBackup copies a running imp unsynced when its freeze fails, and logs the freeze', async () => {
  const ctx = await setupTest();

  ctx.freezer.freeze = () => Promise.reject(new Error('the agent did not answer'));

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const lines = captureImpdLogs();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps.map((imp) => [imp.state, imp.isSynced])).toStrictEqual([['running', false]]);

  expect(lines).toContain(
    'WARNING impd.backup imp=dev no freeze, copied unsynced: the agent did not answer',
  );
});

test('#runBackup keeps an unsynced copy when the thaw reply is lost', async () => {
  const ctx = await setupTest();

  ctx.freezer.thaw = () => Promise.reject(new Error('the agent did not answer'));

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const lines = captureImpdLogs();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps.map((imp) => [imp.state, imp.isSynced])).toStrictEqual([['running', false]]);

  expect(lines).toContain(
    'WARNING impd.backup imp=dev thaw failed (the agent thaws on its own): the agent did not answer',
  );
});

test('#runBackup thaws a running imp and reports it skipped when the disk copy fails', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const source = await ctx.imps.createImp({ name: 'spruce' });

  rmSync(ctx.storage.resolveImpPaths(source.id).disk);

  const run = await backups.runBackup();

  expect({ freezes: ctx.freezes, imps: run.imps, skipped: run.skipped }).toStrictEqual({
    freezes: ['freeze', 'thaw'],
    imps: [],
    skipped: [{ name: 'spruce', reason: expect.stringMatching(/ENOENT/u) }],
  });
});

test('#runBackup uploads intact copies while a requested cleanup removes an orphan', async () => {
  const ctx = await setupTest();

  const uploading = Promise.withResolvers<readonly string[]>();
  const release = Promise.withResolvers<void>();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    restic: {
      ...ctx.restic.restic,
      backup: async (directory, tags) => {
        uploading.resolve([...ctx.freezes]);

        await release.promise;

        return ctx.restic.restic.backup(directory, tags);
      },
    },
  });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{"User":"cedar"}' });

  const source = await ctx.imps.createImp({ name: 'cedar' });

  const disk = ctx.storage.resolveImpPaths(source.id).disk;

  writeFileSync(disk, 'checkpoint bytes');

  const checkpoint = await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({ id: 'cp-cedar', impId: source.id, label: 'before' }),
  );

  writeFileSync(disk, 'captured bytes');

  await ctx.storage.createImpDisk('abandoned', { kind: 'empty' });

  const backup = backups.runBackup();

  ctx.stack.defer(async () => {
    release.resolve();

    await Promise.allSettled([backup]);
  });

  const freezes = await Promise.race([uploading.promise, backup]);

  let swept = false;
  let checkpointWhileUploading: string | undefined;

  const sweep = (async () => {
    try {
      return await ctx.client.system.gc({ orphans: true });
    } finally {
      swept = true;
    }
  })();

  try {
    await waitFor(() => {
      expect(swept).toBeTrue();
    });

    await ctx.client.checkpoints.remove({ name: 'cedar', checkpoint: 'before' });

    await runArtifactRetention(ctx);

    checkpointWhileUploading = await ctx.storage.readPartState(checkpoint.storageKey, 'disk');

    ctx.advance(3_600_000);

    writeFileSync(disk, 'live bytes');
  } finally {
    release.resolve();

    await Promise.allSettled([backup, sweep]);
  }

  const [run, cleanup] = await Promise.all([backup, sweep]);

  const snapshot = join(ctx.repoDir, run.snapshotID);
  const archivedDisk = BACKUP_TREE.buildDisk(source.id);
  const archivedCheckpoint = BACKUP_TREE.buildCheckpointDisk(source.id, checkpoint.id);
  const archivedImage = BACKUP_TREE.buildImageDir('sha256:base');

  await runArtifactRetention(ctx);

  expect({
    freezes,
    imps: run.imps,
    skipped: run.skipped,
    cleanup,
    checkpointWhileUploading,
    checkpointAfterUpload: await ctx.storage.readPartState(checkpoint.storageKey, 'disk'),
    disk: readFileSync(join(snapshot, archivedDisk), 'utf8'),
    checkpoint: readFileSync(join(snapshot, archivedCheckpoint), 'utf8'),
    imageConfig: readFileSync(join(snapshot, archivedImage, 'config.json'), 'utf8'),
    liveDisk: readFileSync(disk, 'utf8'),
  }).toStrictEqual({
    freezes: ['freeze', 'thaw'],
    imps: ['cedar'],
    skipped: [],
    cleanup: { dryRun: false, dropped: [{ kind: 'imp', id: 'abandoned' }], kept: [] },
    checkpointWhileUploading: 'present',
    checkpointAfterUpload: 'missing',
    disk: 'captured bytes',
    checkpoint: 'checkpoint bytes',
    imageConfig: '{"User":"cedar"}',
    liveDisk: 'live bytes',
  });
});

test('#runBackup reuses a stopped disk until the imp runs again', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const holder = ctx.impd.backupWork.keptHolder;

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const source = await ctx.imps.createImp({ name: 'maple', start: false });

  const disk = ctx.storage.resolveImpPaths(source.id).disk;

  writeFileSync(disk, 'initial disk');

  ctx.advance(1);

  await backups.runBackup();

  const first = await ctx.impd.files.listFiles({ holder, label: source.id });

  ctx.advance(1);

  await backups.runBackup();

  const reused = await ctx.impd.files.listFiles({ holder, label: source.id });

  await withNamedImp(ctx.db, 'maple', ctx.imps.startImp);

  writeFileSync(disk, 'changed disk');

  await withNamedImp(ctx.db, 'maple', ctx.imps.stopImp);

  ctx.advance(1);

  const run = await backups.runBackup();
  const replaced = await ctx.impd.files.listFiles({ holder, label: source.id });

  const [initial] = first;
  const [replacement] = replaced;
  const archived = BACKUP_TREE.buildDisk(source.id);
  const bytes = readFileSync(join(ctx.repoDir, run.snapshotID, archived), 'utf8');

  invariant(initial && replacement);

  expect(reused.map((file) => file.id)).toStrictEqual([initial.id]);
  expect(replacement.id).not.toBe(initial.id);
  expect(bytes).toBe('changed disk');
});

test('#restoreBackup brings back every carried field of an imp, each with a value other than its default', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');
  await ctx.createTestImage('ubuntu');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });
  seedLegacyImageFiles(ctx.dataDir, 'ubuntu', { 'config.json': '{}' });

  const plain = await ctx.imps.createImp({ name: 'plain', start: false });

  const imp = await ctx.imps.createImp({
    name: 'maple',
    project: 'garden',
    labels: { team: 'trees' },
    image: 'ubuntu',
    diskMib: 2,
    isDiskGrowPending: true,
    vcpus: 1,
    memoryMib: 512,
    maxMemoryMib: 1024,
    cpuLimit: 0.5,
    cpuWeight: 200,
    owner: { iss: 'https://id.example', sub: 'gardener' },
    httpPort: 8088,
    servicePorts: { api: 9000 },
    isIdentityResetPending: false,
    start: false,
  });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);

  const original = await readStoredImp(ctx.db, imp.id);
  const other = await readStoredImp(ctx.db, plain.id);

  await ctx.imps.destroyImpId(imp.id);
  await backups.restoreBackup({ name: imp.id });

  const restored = await readStoredImp(ctx.db, imp.id);

  invariant(original && other && restored);

  const known = toImpDefinition(original, []);

  const defaults = new Map(Object.entries(toImpDefinition(other, [])));

  // a backup takes no imp with its backups off, and brings no boot back
  const atDefault = Object.entries(known)
    .filter(([field, value]) => Bun.deepEquals(value, defaults.get(field)))
    .map(([field]) => field);

  expect({
    atDefault,
    saved: manifest.imps.find((saved) => saved.id === imp.id)?.copy.definition,
    restored: toImpDefinition(restored, []),
  }).toStrictEqual({ atDefault: ['isBackedUp', 'coldBoots'], saved: known, restored: known });
});

test('#restoreBackup refuses a copy with a field that it does not know, and writes nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  await ctx.client.checkpoints.create({ name: 'maple', label: 'seed' });

  const run = await backups.runBackup();

  await ctx.imps.destroyImpId(imp.id);

  await runArtifactRetention(ctx);

  const path = join(ctx.repoDir, run.snapshotID, 'manifest.json');
  const manifest = readFileSync(path, 'utf8');

  writeFileSync(path, manifest.replace(/"definition":\s*\{/u, '$&"orchard":"plum",'));

  const before = await runSql(ctx.db, 'SELECT id FROM artifacts ORDER BY id');

  await expect(backups.restoreBackup({ name: imp.id })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: expect.stringContaining("can't be read"),
  });

  const imps = await listImps(ctx.db);
  const after = await runSql(ctx.db, 'SELECT id FROM artifacts ORDER BY id');

  expect({
    imps,
    artifacts: after,
    hasStage: existsSync(join(ctx.dataDir, 'backup', 'restore')),
    restores: ctx.restic.restores,
  }).toStrictEqual({ imps: [], artifacts: before, hasStage: false, restores: [] });
});

test('#runBackup keeps one copy of a sleeping imp between runs, and none of an imp that is gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const asleep = await ctx.imps.createImp({ name: 'maple' });

  await ctx.imps.createImp({ name: 'cedar' });

  await withNamedImp(ctx.db, 'maple', ctx.imps.sleepImp);
  await withNamedImp(ctx.db, 'cedar', ctx.imps.sleepImp);

  await backups.runBackup();

  const [first] = await ctx.impd.files.listFiles({
    holder: ctx.impd.backupWork.keptHolder,
    label: asleep.id,
  });

  invariant(first);

  await withNamedImp(ctx.db, 'cedar', ctx.imps.destroyImp);

  ctx.advance(1);

  await backups.runBackup();

  await runArtifactRetention(ctx);

  const copies = await ctx.impd.files.listFiles({ kind: 'backup' });

  expect(copies.map((copy) => ({ id: copy.id, holds: copy.holds }))).toStrictEqual([
    { id: first.id, holds: [{ feature: 'backup', key: 'kept', label: asleep.id }] },
  ]);
});

test('#runBackup reuses the kept disk of an unchanged stopped imp after restart', async () => {
  const ctx = await setupTest();

  const config = buildMockBackupConfig();

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple' });

  writeFileSync(ctx.storage.resolveImpPaths(imp.id).disk, 'maple saved bytes');

  await withNamedImp(ctx.db, 'maple', ctx.imps.stopImp);

  await ctx.restartImpd();

  const backups = createBackupService({ ...ctx.createBackupDeps(), backup: config });

  await backups.runBackup();

  const filter = { holder: ctx.deps.keptHolder, label: imp.id };

  const kept = await ctx.impd.files.listFiles(filter);

  await ctx.restartImpd();

  const restarted = createBackupService({ ...ctx.createBackupDeps(), backup: config });

  const run = await restarted.runBackup();

  const archived = Bun.file(join(ctx.repoDir, run.snapshotID, BACKUP_TREE.buildDisk(imp.id)));

  const archivedBytes = await archived.slice(0, 17).text();
  const reused = await ctx.impd.files.listFiles(filter);

  expect(kept).toHaveLength(1);
  expect(reused.map((file) => file.id)).toStrictEqual(kept.map((file) => file.id));
  expect(archivedBytes).toBe('maple saved bytes');
});

test('#runBackup captures the bytes restored under the same imp ID after restart', async () => {
  const ctx = await setupTest();

  const config = buildMockBackupConfig({ forget: false });
  const backups = createBackupService({ ...ctx.deps, backup: config });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  const disk = ctx.storage.resolveImpPaths(imp.id).disk;

  const earlyAt = new Date(ctx.now());

  const ask = { id: imp.id, by: 'impd' } as const;

  writeFileSync(disk, 'maple early bytes');

  await backups.runBackup();

  ctx.advance(1000);

  await ctx.imps.startImp(ask);

  writeFileSync(disk, 'maple later bytes');

  await ctx.imps.stopImp(ask);
  await backups.runBackup();
  await ctx.imps.destroyImp(ask);

  const later = await backups.restoreBackup({ name: 'maple' });
  const laterBytes = await Bun.file(disk).slice(0, 17).text();

  expect(later.imps.map((restored) => restored.id)).toStrictEqual([imp.id]);
  expect(laterBytes).toBe('maple later bytes');

  await backups.runBackup();

  const filter = { holder: ctx.deps.keptHolder, label: imp.id };

  const kept = await ctx.impd.files.listFiles(filter);

  expect(kept).toHaveLength(1);

  await ctx.imps.destroyImp(ask);

  const earlier = await backups.restoreBackup({ name: 'maple', at: earlyAt });
  const earlierBytes = await Bun.file(disk).slice(0, 17).text();

  expect(earlier.imps.map((restored) => restored.id)).toStrictEqual([imp.id]);
  expect(earlierBytes).toBe('maple early bytes');

  await ctx.restartImpd();

  const restarted = createBackupService({ ...ctx.createBackupDeps(), backup: config });

  const run = await restarted.runBackup();

  const archived = Bun.file(join(ctx.repoDir, run.snapshotID, BACKUP_TREE.buildDisk(imp.id)));

  const archivedBytes = await archived.slice(0, 17).text();
  const replacement = await ctx.impd.files.listFiles(filter);

  expect(archivedBytes).toBe('maple early bytes');
  expect(replacement).toHaveLength(1);
  expect(replacement.map((file) => file.id)).not.toStrictEqual(kept.map((file) => file.id));
});

test.each([0, -60_000])(
  '#runBackup captures a changed disk after the clock step %s',
  async (stepMs) => {
    const ctx = await setupTest();

    const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

    await ctx.createTestImage('base');

    seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

    const imp = await ctx.imps.createImp({ name: 'maple', start: false });

    const disk = ctx.storage.resolveImpPaths(imp.id).disk;

    writeFileSync(disk, 'old disk');

    await backups.runBackup();

    ctx.setClock(ctx.now() + stepMs);

    await withNamedImp(ctx.db, 'maple', ctx.imps.startImp);

    writeFileSync(disk, 'new disk');

    await withNamedImp(ctx.db, 'maple', ctx.imps.stopImp);

    const run = await backups.runBackup();

    const path = BACKUP_TREE.buildDisk(imp.id);

    expect(readFileSync(join(ctx.repoDir, run.snapshotID, path), 'utf8')).toBe('new disk');
  },
);

test('#runBackup keeps the archived disk but drops the local copy if its imp is destroyed during upload', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    restic: {
      ...ctx.restic.restic,
      backup: async (directory, tags) => {
        await ctx.imps.destroyImpId(imp.id);

        return ctx.restic.restic.backup(directory, tags);
      },
    },
  });

  const run = await backups.runBackup();
  const kept = await ctx.impd.files.listFiles({ holder: ctx.deps.keptHolder });

  expect({ archived: run.imps, kept }).toStrictEqual({ archived: ['maple'], kept: [] });
});

test('#runBackup keeps an idle image whose last imp is destroyed when an eviction reaches the upload', async () => {
  updateEnv('IMP_IMAGE_EVICT_HIGH_PERCENT', '80');
  updateEnv('IMP_IMAGE_EVICT_LOW_PERCENT', '60');

  const ctx = await setupTest();

  await ctx.createTestImage('web');

  seedLegacyImageFiles(ctx.dataDir, 'web', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', image: 'web', start: false });

  const uploading: string[] = [];

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    restic: {
      ...ctx.restic.restic,
      backup: async (directory, tags) => {
        await ctx.imps.destroyImpId(imp.id);

        await seedImageLastUsed(ctx, { atMs: 0 });

        ctx.diskUsage.usedBytes = 90 * 1024 ** 3;
        ctx.diskUsage.availableBytes = 10 * 1024 ** 3;

        await ctx.images.runImageEviction();

        const kept = await ctx.images.listImages();

        uploading.push(...kept.map((image) => image.name));

        return ctx.restic.restic.backup(directory, tags);
      },
    },
  });

  await backups.runBackup();
  await ctx.images.runImageEviction();

  const after = await ctx.images.listImages();

  expect({ uploading, after }).toStrictEqual({ uploading: ['web'], after: [] });
});

test('#runBackup records a successful upload when closing its tree fails', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    storage: {
      ...ctx.storage,
      openBackupTree: async (request) => {
        const opened = await ctx.storage.openBackupTree(request);

        return {
          ...opened,
          close: async () => {
            await opened.close();

            throw new Error('archive tree is busy');
          },
        };
      },
    },
  });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'maple', start: false });

  const run = await backups.runBackup();
  const status = await backups.readStatus();
  const files = await ctx.impd.files.listFiles({ holder: ctx.deps.keptHolder });

  expect({
    snapshot: status.points[0]?.id,
    lastRunAt: status.lastRunAt,
    kept: files.length,
  }).toStrictEqual({ snapshot: run.snapshotID, lastRunAt: new Date(ctx.now()), kept: 1 });
});

test('#runBackup commits success even when the maintenance state file cannot be written', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const paths = buildBackupPaths(ctx.dataDir);

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'maple', start: false });

  mkdirSync(paths.state, { recursive: true });

  const run = await backups.runBackup();
  const status = await backups.readStatus();
  const files = await ctx.impd.files.listFiles({ holder: ctx.deps.keptHolder });

  expect({
    snapshot: status.points[0]?.id,
    lastRunAt: status.lastRunAt,
    kept: files.length,
  }).toStrictEqual({ snapshot: run.snapshotID, lastRunAt: new Date(ctx.now()), kept: 1 });
});

test('#runBackup rolls back the kept hold when recording success fails', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'maple', start: false });
  await backups.runBackup();

  const first = await backups.readStatus();
  const kept = await ctx.impd.files.listFiles({ holder: ctx.deps.keptHolder });

  ctx.advance(1000);

  await withNamedImp(ctx.db, 'maple', ctx.imps.startImp);
  await withNamedImp(ctx.db, 'maple', ctx.imps.stopImp);

  await runSql(
    ctx.db,
    `CREATE TRIGGER reject_backup_success BEFORE INSERT ON backup_last_success
    BEGIN SELECT RAISE(ABORT, 'cannot record backup success'); END`,
  );

  await expect(backups.runBackup()).rejects.toThrow('cannot record backup success');

  const status = await backups.readStatus();
  const after = await ctx.impd.files.listFiles({ holder: ctx.deps.keptHolder });
  const temporary = await ctx.impd.files.listFiles({ holder: ctx.deps.runHold.holder });

  expect(status.lastRunAt).toStrictEqual(first.lastRunAt);
  expect(after.map((file) => file.id)).toStrictEqual(kept.map((file) => file.id));
  expect(temporary).toStrictEqual([]);
});

test('#runBackup reports retention refusal alongside the successful upload', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    restic: {
      ...ctx.restic.restic,
      forget: () => Promise.reject(new Error('repository forget failed')),
    },
  });

  const run = await backups.runBackup();
  const status = await backups.readStatus();

  expect({ run, points: status.points, lastRunAt: status.lastRunAt }).toStrictEqual({
    run: {
      snapshotID: 'snap1',
      imps: [],
      skipped: [],
      excluded: [],
      dataAddedBytes: 10,
      durationMs: expect.any(Number),
      warning: 'Could not apply backup retention. See the daemon log for details.',
    },
    points: [{ id: 'snap1', time: new Date(ctx.now()), imps: [] }],
    lastRunAt: new Date(ctx.now()),
  });
});

test('#runScheduled waits for the next run interval when forget fails after upload', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
    restic: {
      ...ctx.restic.restic,
      forget: () => Promise.reject(new Error('repository forget failed')),
    },
  });

  await backups.runScheduled();

  ctx.advance(600_000);

  await backups.runScheduled();

  expect(ctx.restic.readSnapshots().map((point) => point.id)).toStrictEqual(['snap1']);
  expect(ctx.backupLogs).toContain('WARNING impd.backup FORGET FAILED: repository forget failed');
});

test('#runScheduled honors the last run recorded by the preceding daemon', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  const lastRunAt = new Date(ctx.now());

  await Bun.write(buildBackupPaths(ctx.dataDir).state, JSON.stringify({ lastRunAt }));

  ctx.advance(600_000);

  await backups.runScheduled();

  const status = await backups.readStatus();

  expect({ points: status.points, lastRunAt: status.lastRunAt }).toStrictEqual({
    points: [],
    lastRunAt,
  });
});

test('#runBackup drops the run hold once when the success transaction commits', async () => {
  const ctx = await setupTest();

  let drops = 0;

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    files: {
      ...ctx.deps.files,
      dropFiles: (trx, hold, id) => {
        if (hold.holder === ctx.deps.runHold.holder) {
          drops += 1;
        }

        return depsDrop(trx, hold, id);
      },
    },
  });

  const depsDrop = ctx.deps.files.dropFiles;

  await backups.runBackup();

  expect(drops).toBe(1);
});

test('#runBackup reserves room before the database copy, and leaves no copy when there is none', async () => {
  const ctx = await setupTest();

  const paths = buildBackupPaths(ctx.dataDir);

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
    diskBudget: createDiskBudget({
      storage: buildStubStoragePressure({ usedBytes: 1_000_000, availableBytes: 1 }),
      reserveBytes: 0,
    }),
  });

  await expect(backups.runBackup()).rejects.toMatchObject({ code: 'DISK_FULL' });

  expect(existsSync(join(paths.tree, 'database'))).toBeFalse();
});

test('#runBackup needs no room for the database with its setting off', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: false }),
    diskBudget: createDiskBudget({
      storage: buildStubStoragePressure({ usedBytes: 1_000_000, availableBytes: 1 }),
      reserveBytes: 0,
    }),
  });

  const run = await backups.runBackup();

  expect(run).toMatchObject({ imps: [], skipped: [] });
});

test('#runBackup leaves no copy of the database on the host once it is in the snapshot', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  const run = await backups.runBackup();

  const paths = buildBackupPaths(ctx.dataDir);

  expect({
    isInSnapshot: existsSync(join(ctx.repoDir, run.snapshotID, BACKUP_TREE.database)),
    isOnHost: existsSync(join(paths.tree, 'database')),
  }).toStrictEqual({ isInSnapshot: true, isOnHost: false });
});

test('#createBackupService removes the database copies that a cut-off run and an older release left', async () => {
  const ctx = await setupTest();

  const paths = buildBackupPaths(ctx.dataDir);

  await Bun.write(join(paths.tree, 'database', 'impd.sqlite.partial'), 'half a copy');
  await Bun.write(join(paths.directoryPath, 'db.sqlite'), 'the copy of an older release');

  createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  expect({
    isCutOffHere: existsSync(join(paths.tree, 'database')),
    isOlderHere: existsSync(join(paths.directoryPath, 'db.sqlite')),
  }).toStrictEqual({ isCutOffHere: false, isOlderHere: false });
});

test('#runBackup drops interrupted upload holds on restart and keeps the previous successful disk', async () => {
  const ctx = await setupTest();

  const work = ctx.impd.backupWork;
  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const kept = await ctx.imps.createImp({ name: 'maple', start: false });

  ctx.advance(1);

  await backups.runBackup();

  const fromFirstRun = await ctx.impd.files.listFiles({ holder: work.keptHolder, label: kept.id });

  await ctx.imps.createImp({ name: 'cedar' });

  const uploading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const interrupted = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    restic: {
      ...ctx.restic.restic,
      backup: async () => {
        uploading.resolve();

        await release.promise;

        throw new Error('the upload was interrupted');
      },
    },
  }).runBackup();

  ctx.stack.defer(async () => {
    release.resolve();

    await Promise.allSettled([interrupted]);
  });

  await Promise.race([uploading.promise, interrupted]);

  const during = await ctx.impd.files.listFiles({ holder: work.runHold.holder, kind: 'backup' });

  try {
    await ctx.restartImpd();

    await runArtifactRetention(ctx);
  } finally {
    release.resolve();

    await Promise.allSettled([interrupted]);
  }

  const after = await ctx.impd.files.listFiles({ kind: 'backup' });

  expect(during).toHaveLength(2);
  expect(after.map((file) => file.id)).toStrictEqual(fromFirstRun.map((file) => file.id));

  expect(after.flatMap((file) => file.holds)).toStrictEqual([
    { feature: 'backup', key: 'kept', label: kept.id },
  ]);
});

test('#runBackup tags the snapshot with the run and each imp, then forgets', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.createImp({ name: 'idle' });
  await backups.runBackup();

  const [snapshot] = ctx.restic.readSnapshots();

  expect(snapshot?.tags).toStrictEqual([
    'imp-backup',
    expect.stringMatching(/^run=/v),
    'imp=dev',
    'imp=idle',
  ]);

  expect(ctx.restic.calls).toStrictEqual(['unlock', 'backup', 'forget']);
});

test('#runBackup leaves an image builder out of the backup and out of the list of backups', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const dev = await ctx.imps.createImp({ name: 'dev', start: false });

  await ctx.imps.createImp({ name: 'imp-build-x', kind: 'builder', start: false });

  const run = await backups.runBackup();
  const status = await backups.readStatus();
  const copies = await ctx.impd.files.listFiles({ kind: 'backup' });

  expect({
    ran: { imps: run.imps, skipped: run.skipped, excluded: run.excluded },
    listed: status.points.map((point) => point.imps),
    held: copies.map((copy) => copy.holds),
  }).toStrictEqual({
    ran: { imps: ['dev'], skipped: [], excluded: [] },
    listed: [['dev']],
    held: [[{ feature: 'backup', key: 'kept', label: dev.id }]],
  });
});

test('#runBackup records each imp’s settings, checkpoints and image in the manifest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev', httpPort: 3000, memoryMib: 256 });

  await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({
      id: 'cp-one',
      impId: dev.id,
      label: 'one',
      createdAt: new Date('2026-09-01T00:00:00Z'),
    }),
  );

  await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({
      id: 'cp-two',
      impId: dev.id,
      label: 'two',
      createdAt: new Date('2026-09-02T00:00:00Z'),
    }),
  );

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);
  const [recorded] = manifest.imps;

  expect(recorded?.copy.definition).toMatchObject({
    name: 'dev',
    httpPort: 3000,
    memoryMib: 256,
    imageDigest: 'sha256:base',
  });

  expect(recorded?.image).toMatchObject({ kind: 'saved', image: { digest: 'sha256:base' } });
  expect(recorded?.checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one', 'two']);
  expect(manifest.images.images.map((image) => image.digest)).toStrictEqual(['sha256:base']);
});

test('#runBackup leaves out a deleted checkpoint that only a fork holds', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ impId: dev.id, label: 'kept' }));

  const deleted = await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({ impId: dev.id, label: 'deleted' }),
  );

  await seedCheckpointForkHeld(ctx, {
    checkpointId: deleted.id,
    impId: dev.id,
    forkId: 'fork',
  });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);
  const [recorded] = manifest.imps;

  expect(recorded?.checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['kept']);
});

test('#runBackup keeps the database copy and the token out of the snapshot', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);

  expect(readdirSync(snapshotDir)).toIncludeSameMembers(['images', 'imps', 'manifest.json']);
  expect(readFileSync(join(snapshotDir, 'manifest.json'), 'utf8')).not.toContain('token');
});

test('#restoreBackup restores the disk and checkpoints newest first, each checkpoint under the ID it had', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev', httpPort: 3000, memoryMib: 256 });

  const devDisk = buildImpPaths(ctx.dataDir, dev.id).disk;

  writeFileSync(devDisk, 'one');

  await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({
      id: 'cp-one',
      impId: dev.id,
      label: 'one',
      createdAt: new Date('2026-09-01T00:00:00Z'),
      diskBytes: 1003,
    }),
  );

  writeFileSync(devDisk, 'two');

  await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({
      id: 'cp-two',
      impId: dev.id,
      label: 'two',
      createdAt: new Date('2026-09-02T00:00:00Z'),
      diskBytes: 1003,
    }),
  );

  writeFileSync(devDisk, 'now');

  await ctx.client.checkpoints.pin({ name: dev.id, checkpoint: 'cp-one' });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);
  await runArtifactRetention(ctx);

  const result = await backups.restoreBackup({ name: 'dev' });
  const restored = await readImpByName(ctx.db, 'dev');

  invariant(restored);

  const checkpoints = await listCheckpoints(ctx.db, restored.id);
  const newest = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');
  const oldest = await ctx.storage.openPart(checkpoints[1]?.storageKey ?? '', 'disk');

  expect(result.imps).toStrictEqual([{ id: restored.id, name: 'dev', project: null }]);
  expect(restored).toMatchObject({ state: 'stopped', httpPort: 3000, memoryMib: 256 });
  expect(readFileSync(buildImpPaths(ctx.dataDir, restored.id).disk, 'utf8')).toBe('now');

  expect(checkpoints).toStrictEqual([
    {
      id: 'cp-two',
      impId: restored.id,
      label: 'two',
      sizeBytes: expect.toBeNumber(),
      createdAt: new Date('2026-09-02T00:00:00Z'),
      diskBytes: 1003,
      storageKey: expect.toBeString(),
    },
    {
      id: 'cp-one',
      impId: restored.id,
      label: 'one',
      sizeBytes: expect.toBeNumber(),
      createdAt: new Date('2026-09-01T00:00:00Z'),
      diskBytes: 1003,
      storageKey: expect.toBeString(),
    },
  ]);

  expect(readFileSync(newest, 'utf8')).toBe('two');
  expect(readFileSync(oldest, 'utf8')).toBe('one');
  expect(readdirSync(join(ctx.dataDir, 'backup', 'restore'))).toStrictEqual([]);

  const restoredDetails = await ctx.client.checkpoints.listDetails({ name: restored.id });
  const kept = await ctx.client.checkpoints.listKept();

  expect({
    restoredPins: restoredDetails.map((checkpoint) => checkpoint.pinned),
    keptIDs: kept.map((checkpoint) => checkpoint.id),
  }).toStrictEqual({ restoredPins: [false, true], keptIDs: [] });
});

test('#restoreBackup downloads no file that this host still has', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  const disk = buildImpPaths(ctx.dataDir, imp.id).disk;

  writeFileSync(disk, 'before');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-here', impId: imp.id }));

  await ctx.client.checkpoints.pin({ name: imp.id, checkpoint: 'cp-here' });

  writeFileSync(disk, 'now');

  await backups.runBackup();

  await withNamedImp(ctx.db, 'maple', ctx.imps.destroyImp);
  await runArtifactRetention(ctx);

  const downloadsBefore = ctx.restic.restores.length;

  await backups.restoreBackup({ name: 'maple' });

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const checkpoint = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');

  expect({
    downloads: ctx.restic.restores.slice(downloadsBefore),
    checkpointIDs: checkpoints.map((each) => each.id),
    checkpoint: readFileSync(checkpoint, 'utf8'),
    disk: readFileSync(disk, 'utf8'),
  }).toStrictEqual({
    downloads: [],
    checkpointIDs: ['cp-here'],
    checkpoint: 'before',
    disk: 'now',
  });
});

test('#restoreBackup downloads a checkpoint whose files this host has lost, under a new ID', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  writeFileSync(buildImpPaths(ctx.dataDir, imp.id).disk, 'before');

  const saved = await ctx.client.checkpoints.create({ name: imp.id });

  await ctx.client.checkpoints.pin({ name: imp.id, checkpoint: saved.id });

  const [held] = await listCheckpoints(ctx.db, imp.id);

  await backups.runBackup();

  await withNamedImp(ctx.db, 'maple', ctx.imps.destroyImp);

  await ctx.storage.removeArtifact(held?.storageKey ?? '');
  await backups.restoreBackup({ name: 'maple' });

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const checkpoint = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');

  expect(checkpoints.map((each) => each.id)).toStrictEqual([expect.not.toBeOneOf([saved.id])]);
  expect(readFileSync(checkpoint, 'utf8')).toBe('before');
});

test('#restoreBackup downloads a checkpoint whose files a cleanup is removing, under a new ID', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  writeFileSync(buildImpPaths(ctx.dataDir, imp.id).disk, 'before');

  const saved = await ctx.client.checkpoints.create({ name: imp.id });

  await backups.runBackup();

  await withNamedImp(ctx.db, 'maple', ctx.imps.destroyImp);

  const cleanup = runArtifactRetention({
    db: ctx.db,
    storage: { removeArtifact: () => Promise.reject(new Error('the disk is busy')) },
  });

  await expect(cleanup).rejects.toThrow();

  await backups.restoreBackup({ name: 'maple' });

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const checkpoint = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');

  expect(checkpoints.map((each) => each.id)).toStrictEqual([expect.not.toBeOneOf([saved.id])]);
  expect(readFileSync(checkpoint, 'utf8')).toBe('before');
});

test('#restoreBackup downloads a checkpoint whose files go just before it holds them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  writeFileSync(buildImpPaths(ctx.dataDir, imp.id).disk, 'before');

  const saved = await ctx.client.checkpoints.create({ name: imp.id });

  const files = ctx.deps.files;

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    files: {
      ...files,
      createFiles: (request, write) =>
        files.createFiles(request, write, async (trx) => {
          await ctx.impd.copyWork.transactions.write(trx, async (active) => {
            active.markMutation();

            await seedArtifactGone(active, { artifactId: saved.id });
          });

          return null;
        }),
    },
  });

  await backups.runBackup();

  await withNamedImp(ctx.db, 'maple', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'maple' });

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const checkpoint = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');

  expect(checkpoints.map((each) => each.id)).toStrictEqual([expect.not.toBeOneOf([saved.id])]);
  expect(readFileSync(checkpoint, 'utf8')).toBe('before');
});

test('#restoreBackup gives a copy beside its imp the original’s checkpoints, downloading none of them', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  const checkpoint = await seedLegacyCheckpoint(
    ctx,
    buildMockNewCheckpoint({ id: 'cp-one', impId: imp.id }),
  );

  await backups.runBackup();

  const downloadsBefore = ctx.restic.restores.length;

  await backups.restoreBackup({ name: 'maple', as: 'copy' });

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  const own = await listCheckpoints(ctx.db, imp.id);
  const copied = await listCheckpoints(ctx.db, copy.id);

  expect({
    downloads: ctx.restic.restores.slice(downloadsBefore),
    own,
    copied,
  }).toStrictEqual({
    downloads: [],
    own: [checkpoint],
    copied: [{ ...checkpoint, impId: copy.id }],
  });
});

test('#restoreBackup keeps the checkpoints of a copy beside its imp once the original is removed', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const imp = await ctx.imps.createImp({ name: 'maple', start: false });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: imp.id }));

  await backups.runBackup();
  await backups.restoreBackup({ name: 'maple', as: 'copy' });

  const copy = await readImpByName(ctx.db, 'copy');

  invariant(copy);

  await withNamedImp(ctx.db, 'maple', ctx.imps.destroyImp);
  await runArtifactRetention(ctx);

  const checkpoints = await listCheckpoints(ctx.db, copy.id);
  const disk = await ctx.storage.readPartState(checkpoints[0]?.storageKey ?? '', 'disk');

  expect({ ids: checkpoints.map((each) => each.id), disk }).toStrictEqual({
    ids: ['cp-one'],
    disk: 'present',
  });
});

test('#restoreBackup keeps the imp’s ID and guest identity when the original is gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'dev' });

  const restored = await readImpByName(ctx.db, 'dev');

  expect(restored?.id).toBe(dev.id);
  expect(restored?.isIdentityResetPending).toBeFalse();
});

test('#restoreBackup keeps the imp’s owner and labels', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const owner = { iss: 'host:h1', sub: 'token:tok-1' };

  await ctx.imps.createImp({
    name: 'dev',
    owner,
    labels: { tier: 'web' },
  });

  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp).toMatchObject({
    owner,
    project: null,
    labels: { tier: 'web' },
  });
});

test('#restoreBackup keeps the imp’s CPU limit and weight', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', cpuLimit: 0.5, cpuWeight: 20 });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const restored = await backups.restoreBackup({ name: 'dev' });
  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.cpu).toStrictEqual({ limit: 0.5, weight: 20 });
  expect(restored.loweredCpuLimits).toStrictEqual([]);
});

test('#restoreBackup lowers a CPU limit above the host’s cores to them, and says so', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  // the backup of a host with more cores than this one
  await runSql(ctx.db, 'UPDATE imps SET cpu_limit = ? WHERE id = ?', [16, dev.id]);

  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const restored = await backups.restoreBackup({ name: 'dev', as: 'back' });
  const imp = await readImpByName(ctx.db, 'back');

  expect(imp?.cpu).toStrictEqual({ limit: 8, weight: 100 });
  expect(restored.loweredCpuLimits).toStrictEqual([{ imp: 'back', from: 16, to: 8 }]);
});

test('#restoreBackup says which imps were public, and leaves them off the internet', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const web = await ctx.imps.createImp({ name: 'web', project: 'shop' });

  await ctx.imps.createImp({ name: 'dev' });

  await seedImpExposure(ctx.db, web.id, { auth: 'none', user: null, hash: null });

  await backups.runBackup();
  await ctx.imps.destroyImpId(web.id);

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const restored = await backups.restoreBackup({ all: true });
  const imps = await listImps(ctx.db);
  const stored = await createTestExposureStore(ctx.db);
  const exposures = await stored.store.readExposures(imps.map((imp) => toTagged<ImpID>(imp.id)));

  expect(restored.imps.map((imp) => imp.name)).toIncludeSameMembers(['dev', 'web']);
  expect(restored.wasPublic).toStrictEqual(['shop/web']);
  expect([...exposures]).toBeEmpty();
});

test('#restoreBackup leaves the catalog and awake deadline on the original imp', async () => {
  const catalog = createTestCatalog();

  const ctx = await setupTest(catalog.options);

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const source = await ctx.imps.createImp({ name: 'orchard' });

  const awakeUntilMs = ctx.now() + 900_000;

  await catalog.add(ctx.impd.tableCore, source.id, 'harvest');

  await seedAwakeUntil(ctx.impd.tableCore, source.id, awakeUntilMs);

  await backups.runBackup();

  const restored = await backups.restoreBackup({ name: 'orchard', as: 'orchard-restored' });
  const copy = await ctx.client.imps.get({ name: 'orchard-restored' });
  const original = await ctx.client.imps.get({ name: source.id });

  expect({
    restoredNames: restored.imps.map((imp) => imp.name),
    copyCatalog: await catalog.list(copy.id),
    copyHold: copy.holdUntil,
    sourceCatalog: await catalog.list(source.id),
    sourceHold: original.holdUntil,
  }).toStrictEqual({
    restoredNames: ['orchard-restored'],
    copyCatalog: [],
    copyHold: undefined,
    sourceCatalog: ['harvest'],
    sourceHold: new Date(awakeUntilMs),
  });
});

test('#restoreBackup recovers the disk, image and checkpoint from a version 1 backup without a database', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const archive = join(ctx.repoDir, 'old-tree');
  const disk = 'imps/rowan-id/disk/rootfs.ext4';
  const checkpoint = 'imps/rowan-id/checkpoints/before-id/rootfs.ext4';

  await Bun.write(join(archive, disk), 'old rowan disk');
  await Bun.write(join(archive, checkpoint), 'old checkpoint');
  await Bun.write(join(archive, 'images', 'rowan-base', 'rootfs.ext4'), 'old image');
  await Bun.write(join(archive, 'images', 'rowan-base', 'config.json'), '{}');

  await Bun.write(
    join(archive, 'manifest.json'),
    JSON.stringify({
      version: 1,
      runId: 'old-run',
      createdAt: '2026-10-02T00:00:00.000Z',
      imps: [
        {
          id: 'rowan-id',
          name: 'rowan',
          imageDigest: 'sha256:rowan-base',
          vcpus: 1,
          memoryMib: 256,
          httpPort: 3000,
          state: 'stopped',
          synced: true,
          dir: 'imps/rowan-id',
          disk,
          diskBytes: 4096,
          checkpoints: [
            {
              id: 'before-id',
              label: 'before',
              createdAt: '2026-10-01T00:00:00.000Z',
              disk: checkpoint,
              diskBytes: 4096,
            },
          ],
        },
      ],
      images: [
        {
          name: 'rowan-base',
          ref: 'rowan-base',
          digest: 'sha256:rowan-base',
          arch: readHostGuestArch(),
          sizeBytes: 9,
          dir: 'images/rowan-base',
        },
      ],
    }),
  );

  await ctx.restic.restic.backup(archive, ['run=old-run', 'imp=rowan']);
  await backups.restoreBackup({ name: 'rowan' });

  const imp = await readImpByName(ctx.db, 'rowan');

  invariant(imp);

  const [savedCheckpoint] = await listCheckpoints(ctx.db, imp.id);
  const image = await readImageByName(ctx.db, 'rowan-base');

  invariant(savedCheckpoint && image);

  const checkpointDisk = await ctx.storage.openPart(savedCheckpoint.storageKey, 'disk');
  const imageDisk = await ctx.storage.openPart(image.storageKey, 'disk');

  expect({
    name: imp.name,
    disk: await Bun.file(ctx.storage.resolveImpPaths(imp.id).disk).slice(0, 14).text(),
    checkpoint: [savedCheckpoint.label, await Bun.file(checkpointDisk).slice(0, 14).text()],
    image: [imp.imageName, await Bun.file(imageDisk).text()],
  }).toStrictEqual({
    name: 'rowan',
    disk: 'old rowan disk',
    checkpoint: ['before', 'old checkpoint'],
    image: ['rowan-base', 'old image'],
  });
});

test('#restoreBackup restores an imp from a manifest with no CPU settings with the defaults', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', cpuLimit: 0.5, cpuWeight: 20 });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    imps: manifest.imps.map((imp) => {
      const { cpuLimit: _limit, cpuWeight: _weight, isPublic: _public, ...older } = imp;

      return older;
    }),
  }));

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const restored = await backups.restoreBackup({ name: 'dev' });
  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.cpu).toStrictEqual({ limit: null, weight: 100 });
  expect(restored.wasPublic).toStrictEqual([]);
});

test.each(['085_add_artifact_arrivals', '087_add_session_storage'])(
  '#restoreBackup restores every imp from a version 1 point with database schema %s',
  async (schema) => {
    const ctx = await setupTest();

    const backups = createBackupService({
      ...ctx.deps,
      backup: buildMockBackupConfig({ database: true }),
    });

    await ctx.createTestImage('base');

    seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

    const original = await ctx.imps.createImp({ name: 'rowan', start: false });

    writeFileSync(ctx.storage.resolveImpPaths(original.id).disk, 'archived rowan disk');

    const run = await backups.runBackup();

    const archive = join(ctx.repoDir, run.snapshotID);
    const copyPath = join(archive, 'database', 'impd.sqlite');
    const previous = createUnmigratedDatabase();

    await runMigrationsTo(previous, schema, REGISTERED_MIGRATIONS);

    rmSync(copyPath);

    await runSql(previous, 'VACUUM INTO ?', [copyPath]);

    writeLegacySnapshot(archive, (manifest) => ({
      ...manifest,
      database: { file: 'database/impd.sqlite', sizeBytes: statSync(copyPath).size },
    }));

    await withNamedImp(ctx.db, 'rowan', ctx.imps.destroyImp);

    const restored = await backups.restoreBackup({ all: true });

    const [imp] = restored.imps;

    invariant(imp);

    const disk = ctx.storage.resolveImpPaths(imp.id).disk;

    expect({ name: imp.name, disk: await Bun.file(disk).slice(0, 19).text() }).toStrictEqual({
      name: 'rowan',
      disk: 'archived rowan disk',
    });
  },
);

test('#restoreBackup with the preceding reader refuses a newer database copy and can restore an individual imp', async () => {
  const previous = '088_add_backup_and_watchdog_files';

  const migrations = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name <= previous),
  );

  const ctx = await setupTest({
    boundaries: {
      openDatabase: async (path) => {
        const copy = createUnmigratedDatabase(path);

        await runMigrationsTo(copy, previous, migrations);

        return copy;
      },
    },
  });

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'rowan', start: false });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID));

  await withNamedImp(ctx.db, 'rowan', ctx.imps.destroyImp);

  await expect(backups.restoreBackup({ all: true })).rejects.toThrow(
    "the database is at migration 104_drop_unread_data, newer than this impd's last, 088_add_backup_and_watchdog_files",
  );

  const missing = await readImpByName(ctx.db, 'rowan');
  const restored = await backups.restoreBackup({ name: 'rowan' });

  expect({ before: missing, restored: restored.imps.map((imp) => imp.name) }).toStrictEqual({
    before: undefined,
    restored: ['rowan'],
  });
});

test('#runBackup records the digest an imp cloned from beside the image the backup holds', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', ['sha256:older', dev.id]);

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect({ image: imp?.image, clonedFrom: imp?.copy.definition.imageDigest }).toMatchObject({
    image: { kind: 'saved', image: { digest: 'sha256:base' } },
    clonedFrom: 'sha256:older',
  });
});

test('#runBackup records an imp whose image this host holds no copy of by its image’s name and digest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const saved = await ctx.createTestImage('saved');

  await ctx.imps.createImp({
    name: 'dev',
    image: { kind: 'absent', name: 'gone', digest: 'sha256:gone', arch: readHostGuestArch() },
    diskFiles: { id: saved.id, diskBytes: 1024 * 1024 },
  });

  await ctx.images.removeImage('saved');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);
  const [imp] = manifest.imps;

  expect({ imp, images: manifest.images.images }).toMatchObject({
    imp: {
      image: { kind: 'absent' },
      copy: { definition: { imageName: 'gone', imageDigest: 'sha256:gone' } },
    },
    images: [],
  });
});

test('#restoreBackup restores an imp whose image this host holds no copy of, with its image’s name and digest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const saved = await ctx.createTestImage('saved');

  await ctx.imps.createImp({
    name: 'dev',
    image: { kind: 'absent', name: 'gone', digest: 'sha256:gone', arch: readHostGuestArch() },
    diskFiles: { id: saved.id, diskBytes: 1024 * 1024 },
  });

  await ctx.images.removeImage('saved');
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'dev' });

  const restored = await readImpByName(ctx.db, 'dev');

  expect(restored).toMatchObject({ imageName: 'gone', imageDigest: 'sha256:gone' });
});

test('#restoreBackup gives the restored imp the digest it cloned from', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', ['sha256:older', dev.id]);

  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'dev' });

  const restored = await readImpByName(ctx.db, 'dev');

  expect(restored?.imageDigest).toBe('sha256:older');
});

test('#restoreBackup gives an imp from a manifest with no cloned digest its image’s digest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', ['sha256:older', dev.id]);

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    imps: manifest.imps.map((imp) => {
      const { clonedDigest: _dropped, ...older } = imp;

      return older;
    }),
  }));

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await backups.restoreBackup({ name: 'dev' });

  const restored = await readImpByName(ctx.db, 'dev');

  expect(restored?.imageDigest).toBe('sha256:base');
});

test('#restoreBackup keeps each checkpoint’s capture identity when a different imp owns the replay', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const original = await ctx.imps.createImp({
    name: 'orchard',
    start: false,
    isIdentityResetPending: true,
  });

  await ctx.client.checkpoints.create({ name: 'orchard', label: 'inherited' });

  ctx.advance(1000);

  await ctx.client.imps.start({ name: 'orchard' });
  await ctx.client.imps.stop({ name: 'orchard' });
  await ctx.client.checkpoints.create({ name: 'orchard', label: 'settled' });
  await backups.runBackup();
  await backups.restoreBackup({ name: 'orchard', as: 'grove' });

  const copy = await readImpByName(ctx.db, 'grove');

  invariant(copy);

  const checkpoints = await listCheckpoints(ctx.db, copy.id);

  expect(copy.id).not.toBe(original.id);

  expect(
    checkpoints.map((checkpoint) => ({
      impId: checkpoint.impId,
      label: checkpoint.label,
      identity: checkpoint.identity,
    })),
  ).toStrictEqual([
    { impId: copy.id, label: 'settled', identity: { origin: original.id, wasPending: false } },
    { impId: copy.id, label: 'inherited', identity: { origin: original.id, wasPending: true } },
  ]);
});

test('#restoreBackup brings a checkpoint from before the first boot, and a rollback to it asks for a new identity', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'orchard', start: false, isIdentityResetPending: true });
  await ctx.client.checkpoints.create({ name: 'orchard', label: 'inherited' });
  await backups.runBackup();
  await ctx.client.imps.remove({ name: 'orchard' });
  await backups.restoreBackup({ name: 'orchard' });
  await ctx.client.imps.start({ name: 'orchard' });
  await ctx.client.imps.stop({ name: 'orchard' });

  const before = ctx.fake.boots.length;

  await ctx.client.checkpoints.restore({ name: 'orchard', checkpoint: 'inherited' });
  await ctx.client.imps.start({ name: 'orchard' });

  expect(ctx.fake.boots.slice(before).map((boot) => boot.isIdentityReset)).toStrictEqual([true]);
});

test('#restoreBackup keeps the pending identity after a restore and recapture before boot', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  const original = await ctx.imps.createImp({
    name: 'hazel',
    start: false,
    isIdentityResetPending: true,
  });

  await ctx.client.checkpoints.create({ name: 'hazel', label: 'before' });
  await ctx.client.imps.start({ name: 'hazel' });
  await ctx.client.imps.stop({ name: 'hazel' });
  await ctx.client.checkpoints.restore({ name: 'hazel', checkpoint: 'before' });

  ctx.advance(1000);

  await ctx.client.checkpoints.create({ name: 'hazel', label: 'again' });
  await backups.runBackup();
  await backups.restoreBackup({ name: 'hazel', as: 'willow' });

  const copy = await readImpByName(ctx.db, 'willow');

  invariant(copy);

  const checkpoints = await listCheckpoints(ctx.db, copy.id);

  expect(checkpoints.map((checkpoint) => [checkpoint.label, checkpoint.identity])).toStrictEqual([
    ['again', { origin: original.id, wasPending: true }],
    ['before', { origin: original.id, wasPending: true }],
  ]);
});

test('#runBackup records an identity reset completed between the database snapshot and the disk copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  seedLegacyImageFiles(ctx.dataDir, 'base', { 'config.json': '{}' });

  await ctx.imps.createImp({ name: 'amber' });
  await ctx.imps.createImp({ name: 'birch', start: false, isIdentityResetPending: true });

  const freezing = Promise.withResolvers<void>();
  const restarted = Promise.withResolvers<void>();

  ctx.freezer.freeze = () => {
    freezing.resolve();

    return restarted.promise;
  };

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const backup = backups.runBackup();

  const first = await Promise.race([freezing.promise, backup]);

  invariant(first === undefined);

  try {
    await ctx.client.imps.start({ name: 'birch' });
    await ctx.client.imps.stop({ name: 'birch' });
  } finally {
    restarted.resolve();

    await Promise.allSettled([backup]);
  }

  const run = await backup;

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);

  expect(
    manifest.imps.map((imp) => [imp.name, imp.copy.definition.needsNewIdentity]),
  ).toStrictEqual([
    ['amber', false],
    ['birch', false],
  ]);
});

test('#restoreBackup gives a copy restored beside its imp a new ID and guest identity', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await backups.runBackup();
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const copy = await readImpByName(ctx.db, 'back');

  invariant(copy);

  expect(copy.id).not.toBe(dev.id);
  expect(copy.isIdentityResetPending).toBeTrue();
});

test('#restoreBackup keeps an old image it reuses when an eviction reaches the restore as it picks the image', async () => {
  updateEnv('IMP_IMAGE_EVICT_HIGH_PERCENT', '80');
  updateEnv('IMP_IMAGE_EVICT_LOW_PERCENT', '60');

  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 2));

  const gate = buildQueryGate('sha256:web-1111111');

  ctx.stack.defer(() => {
    gate.release();
  });

  const gatedDb = gate.wrap(ctx.db);

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    readImage: (saved) => readRestoredImage(gatedDb, saved, ctx.now()),
  });

  await ctx.createTestImage('web-1111111');

  writeFileSync(join(ctx.dataDir, 'images', 'web-1111111', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', image: 'web-1111111' });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await ctx.createTestImage('evictable');

  await seedImageLastUsed(ctx, { name: 'web-1111111', atMs: Date.parse('2026-08-01T00:00:00Z') });
  await seedImageLastUsed(ctx, { name: 'evictable', atMs: Date.parse('2026-08-02T00:00:00Z') });

  ctx.diskUsage.usedBytes = 90 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 10 * 1024 ** 3;

  gate.arm();

  const restoring = backups.restoreBackup({ name: 'dev' });

  await gate.reached;

  await ctx.images.runImageEviction();

  const evicted = await readImageByName(ctx.db, 'evictable');

  gate.release();

  await restoring;

  const image = await readImageByName(ctx.db, 'web-1111111');
  const dev = await readImpByName(ctx.db, 'dev');

  expect(image?.name).toBe('web-1111111');
  expect(dev?.imageArtifactId).toBe(image?.id);
  expect(evicted).toBeUndefined();
});

test('#restoreBackup records its clock as the last use of an image row it writes', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('web-1111111');

  writeFileSync(join(ctx.dataDir, 'images', 'web-1111111', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', image: 'web-1111111' });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await ctx.images.removeImage('web-1111111');

  await runArtifactRetention(ctx);

  await backups.restoreBackup({ name: 'dev' });

  const lastUsedAt = await readImageLastUsed(ctx.db, 'web-1111111');

  expect(lastUsedAt).toStrictEqual(new Date(ctx.now()));
});

test('#restoreBackup restores the newest backup at or before --at that holds the imp', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'early');

  await backups.runBackup();

  const halfway = ctx.now() + 30 * 60 * 1000;

  ctx.advance(60 * 60 * 1000);

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'later');

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await backups.restoreBackup({ name: 'dev', as: 'back', at: new Date(halfway) });

  const back = await readImpByName(ctx.db, 'back');

  invariant(back);

  expect(readFileSync(buildImpPaths(ctx.dataDir, back.id).disk, 'utf8')).toBe('early');
});

test('#restoreBackup restores the newest backup without --at', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'early');

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'later');

  const later = await backups.runBackup();

  const lines = captureImpdLogs();

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const back = await readImpByName(ctx.db, 'back');

  invariant(back);

  expect(readFileSync(buildImpPaths(ctx.dataDir, back.id).disk, 'utf8')).toBe('later');

  expect(lines).toContain(
    `INFO impd.backup imp=back restored from ${later.snapshotID} (2026-10-02T01:00:00.000Z)`,
  );
});

test('#restoreBackup rejects a restore --at before every backup as NOT_FOUND', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 2));

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  await expect(
    backups.restoreBackup({ name: 'dev', as: 'back', at: new Date('2026-10-01T00:00:00Z') }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'backup dev at 2026-10-01T00:00:00.000Z not found',
  });
});

test('#restoreBackup rejects a restore over an imp of the same name as CONFLICT', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  await expect(backups.restoreBackup({ name: 'dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'an imp named dev exists; restore it --as another name',
  });
});

test('#restoreBackup restores a project imp from the backup that holds it, not the newest one that holds its name', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'pr-52', project: 'other' });
  await backups.runBackup();

  const restored = await backups.restoreBackup({ name: 'forge/pr-52' });
  const found = await readImpByRef(ctx.db, { kind: 'name', project: 'forge', name: 'pr-52' });

  expect(restored.imps).toStrictEqual([expect.objectContaining({ id: forge.id, name: 'pr-52' })]);
  expect(found?.id).toBe(forge.id);
});

test('#restoreBackup finds a deleted imp by its ID in an older backup', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();
  await backups.restoreBackup({ name: forge.id });

  const found = await readImpByRef(ctx.db, { kind: 'name', project: 'forge', name: 'pr-52' });

  expect(found?.id).toBe(forge.id);
});

test('#restoreBackup restores a project imp beside a namesake in another project or in none', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });

  await backups.runBackup();
  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'pr-52', project: 'other' });
  await ctx.imps.createImp({ name: 'pr-52' });
  await backups.restoreBackup({ name: 'forge/pr-52' });

  const found = await readImpByRef(ctx.db, { kind: 'name', project: 'forge', name: 'pr-52' });

  expect(found?.id).toBe(forge.id);
});

test('#restoreBackup rejects a restore over a namesake in the same project as CONFLICT', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });
  await backups.runBackup();

  await expect(backups.restoreBackup({ name: 'forge/pr-52' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'an imp named forge/pr-52 exists; restore it --as another name',
  });
});

test('#restoreBackup rejects a restore of a project imp whose host label an imp with no project holds, and restores nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();
  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'web--forge' });

  await expect(backups.restoreBackup({ name: forge.id })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('would share its host label web--forge with imp web--forge'),
  });
});

test('#restoreBackup rejects a restore of a project imp --as a name too short for a project', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });
  await backups.runBackup();

  await expect(backups.restoreBackup({ name: 'forge/pr-52', as: 'ab' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('#restoreBackup rejects a manifest that puts an imp in an invalid project, and restores nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });
  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotID, 'manifest.json');
  const stored = readFileSync(manifestPath, 'utf8');

  writeFileSync(manifestPath, stored.replaceAll(/"project":\s*null/gv, '"project":"Shop"'));

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await expect(backups.restoreBackup({ name: dev.id })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('#restoreBackup grants a restored project imp its secrets, and its namesake none', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'pr-52', project: 'forge' });

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'forge/pr-52', 'gh');

  await backups.runBackup();
  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'pr-52' });
  await backups.restoreBackup({ name: 'forge/pr-52' });

  const restoredGrants = await listGrants(ctx, 'forge/pr-52');
  const namesakeGrants = await listGrants(ctx, 'pr-52');

  expect(restoredGrants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
  expect(namesakeGrants).toStrictEqual([]);
});

test('#restoreBackup rejects a restore of all imps on a host with imps as PRECONDITION_FAILED', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  await expect(backups.restoreBackup({ all: true })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      "impd has 1 imps already; restore --all --merge leaves them as they are and adds the backup's other imps",
  });
});

test('#restoreBackup leaves the host’s own imps as they are in a merged restore of all imps, and restores the missing one', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await ctx.imps.createImp({ name: 'web' });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'web', ctx.imps.destroyImp);

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'work done since');

  const result = await backups.restoreBackup({ all: true, merge: true });

  expect(result.skipped).toStrictEqual(['dev']);
  expect(result.imps.map((imp) => imp.name)).toStrictEqual(['web']);
  expect(readFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'utf8')).toBe('work done since');
});

test('#restoreBackup rejects a restore that names neither an imp nor all of them as BAD_REQUEST', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await expect(backups.restoreBackup({})).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'restore one imp by name, or all of them',
  });
});

test('#restoreBackup rejects a restore of a malformed imp name as BAD_REQUEST, with no imp restored', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await expect(backups.restoreBackup({ name: 'bad/ref/value' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'bad/ref/value is not an imp name or ID',
  });
});

test('#restoreBackup refuses a malformed imp name even when the caller clears it during the restic unlock', async () => {
  const ctx = await setupTest();

  const input: { name?: string | undefined } = { name: 'bad/ref/value' };

  const backups = createBackupService({
    ...ctx.deps,
    restic: {
      ...ctx.restic.restic,
      unlock: async () => {
        input.name = undefined;

        await ctx.restic.restic.unlock();
      },
    },
    backup: buildMockBackupConfig(),
  });

  await expect(backups.restoreBackup(input)).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'bad/ref/value is not an imp name or ID',
  });
});

test('#restoreBackup rejects a restore that names an imp and all of them as BAD_REQUEST', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await expect(backups.restoreBackup({ name: 'dev', all: true })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'restore one imp by name, or all of them',
  });
});

test('#restoreBackup rejects a restore of all imps under another name as BAD_REQUEST', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await expect(backups.restoreBackup({ all: true, as: 'back' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: '`as` renames one imp, not all of them',
  });
});

test('#restoreBackup restores every imp and its image on a fresh host, renaming an image whose name is taken', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  await ctx.imps.createImp({ name: 'web' });
  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  await fresh.createTestImage('other');

  await seedImageName(fresh, { to: 'base' });

  await freshBackups.restoreBackup({ all: true });

  const imps = await listImps(fresh.db);
  const freshDev = await readImpByName(fresh.db, 'dev');

  invariant(freshDev);

  expect(imps.map((imp) => [imp.name, imp.state, imp.imageName])).toStrictEqual([
    ['dev', 'stopped', 'base-base'],
    ['web', 'stopped', 'base-base'],
  ]);

  expect(readFileSync(buildImpPaths(fresh.dataDir, freshDev.id).disk, 'utf8')).toBe('now');
});

test('#restoreBackup refuses a restore of all imps whose entries share a host label, and writes none of them', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const inYard = await ctx.imps.createImp({ name: 'one' });

  await ctx.imps.createImp({ name: 'forge--yard' });

  // a row from before impd refused a shared label
  await runSql(ctx.db, "UPDATE imps SET name = 'forge', project = 'yard' WHERE id = ?", [
    inYard.id,
  ]);

  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  await expect(freshBackups.restoreBackup({ all: true })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('would share its host label forge--yard with imp'),
  });

  const left = await listImps(fresh.db);

  expect(left).toStrictEqual([]);
});

test.each(['web', 'api--web'])(
  '#restoreBackup refuses the API label %s before restoring any imp',
  async (label) => {
    const ctx = await setupTest();

    const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

    await ctx.createTestImage('base');

    writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

    await ctx.imps.createImp({ name: 'dev' });
    await ctx.imps.createImp({ name: 'web', servicePorts: { api: 8080 } });
    await backups.runBackup();

    const fresh = await startTestImpd(ctx.stack, {
      env: {
        IMP_DOMAIN: 'imp.test',
        IMP_API_HOST: `${label}.imp.test`,
        IMP_DNS_PROVIDER: 'challtestsrv',
        IMP_DNS_API_URL: 'http://127.0.0.1:1',
        IMP_ACME_DIRECTORY: 'http://127.0.0.1:1/directory',
        IMP_E2E: '1',
      },
    });

    const freshBackups = createBackupService({
      runCommand,
      backup: buildMockBackupConfig(),
      ...fresh.impd.backupWork,
      diskBudget: fresh.diskBudget,
      restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
      now: ctx.now,
    });

    await fresh.createTestImage('other');

    await seedImageName(fresh, { to: 'base' });

    const failure = await freshBackups
      .restoreBackup({ all: true })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(`${label}.imp.test serves impd's API`),
    });

    const dev = await readImpByName(fresh.db, 'dev');

    expect(dev).toBeUndefined();
  },
);

test('#restoreBackup brings an imp back without its image when both names the image could take are taken', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  await fresh.createTestImage('other');

  await seedImageName(fresh, { from: 'other', to: 'base' });

  await fresh.createTestImage('third');

  await seedImageName(fresh, { from: 'third', to: 'base-base' });

  const restored = await freshBackups.restoreBackup({ name: 'dev' });
  const imps = await listImps(fresh.db);

  expect(imps.map((imp) => [imp.name, imp.state])).toStrictEqual([['dev', 'stopped']]);

  expect(restored.failed).toStrictEqual([
    {
      imp: 'base',
      reason:
        'image base: images base and base-base both exist, or an alias holds one of them; remove one to import this image',
    },
  ]);
});

test('#restoreBackup brings back the other imps when it can’t read the image of one', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');
  await ctx.createTestImage('tools');
  await ctx.imps.createImp({ name: 'broken', image: 'base' });
  await ctx.imps.createImp({ name: 'dev', image: 'tools' });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'broken', ctx.imps.destroyImp);
  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  ctx.advance(1000);

  ctx.db.sqlite.run(
    `CREATE TRIGGER refuse_use BEFORE UPDATE ON image_file_metadata WHEN NEW.digest = 'sha256:base'
     BEGIN SELECT RAISE(ABORT, 'the use of the image was refused'); END`,
  );

  const restored = await backups.restoreBackup({ all: true });

  expect({
    imps: restored.imps.map((imp) => imp.name),
    failed: restored.failed?.map((each) => each.imp),
  }).toStrictEqual({ imps: ['dev'], failed: ['base', 'broken'] });
});

test('#runBackup records templates with their source imp and an identity reset still owed', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.client.templates.create({ imp: 'dev', name: 'tools' });
  await ctx.client.templates.create({ imp: 'dev', name: 'spare' });
  await ctx.imps.createImp({ name: 'copy', image: 'tools', start: false });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);

  expect(manifest.images.images).toMatchObject([
    { name: 'base', source: 'oci', sourceImp: null },
    { name: 'spare', source: 'imp', sourceImp: dev.id },
    { name: 'tools', source: 'imp', sourceImp: dev.id },
  ]);

  expect(
    manifest.imps.map((imp) => [imp.name, imp.copy.definition.needsNewIdentity]),
  ).toStrictEqual([
    ['copy', true],
    ['dev', false],
  ]);
});

test('#restoreBackup restores unused templates with all imps, tagging one whose name is taken', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.client.templates.create({ imp: 'dev', name: 'tools' });
  await ctx.client.templates.create({ imp: 'dev', name: 'spare' });
  await ctx.imps.createImp({ name: 'copy', image: 'tools', start: false });
  await backups.runBackup();

  const tools = await readImageByName(ctx.db, 'tools');

  invariant(tools);

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  await fresh.createTestImage('tools');
  await freshBackups.restoreBackup({ all: true });

  const spare = await readImageByName(fresh.db, 'spare');
  const copy = await readImpByName(fresh.db, 'copy');
  const imps = await listImps(fresh.db);

  invariant(copy);

  expect(imps.map((imp) => [imp.name, imp.imageName])).toStrictEqual([
    ['copy', `tools-${tools.digest.slice(-8)}`],
    ['dev', 'base'],
  ]);

  expect(spare).toMatchObject({ source: 'imp', sourceImpID: dev.id });
  expect(copy.isIdentityResetPending).toBeTrue();
  expect(readFileSync(buildImpPaths(fresh.dataDir, copy.id).disk, 'utf8')).toBe('now');
});

test('#restoreBackup leaves no imp behind when a restore fails part way', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  const run = await backups.runBackup();

  await runArtifactRetention(ctx);

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  rmSync(join(ctx.repoDir, run.snapshotID, manifest.imps[0]?.disk.path ?? ''));

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow('ENOENT');

  const copy = await readImpByName(ctx.db, 'copy');

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', 'cp-one')
    .execute();

  expect({
    downloads: ctx.restic.restores,
    copy,
    holders: holds.map((hold) => hold.holder),
    workDir: readdirSync(join(ctx.dataDir, 'backup', 'restore')),
  }).toStrictEqual({
    downloads: [`imps/${dev.id}/disk`],
    copy: undefined,
    holders: [`checkpoints:${dev.id}`],
    workDir: [],
  });
});

test('#restoreBackup brings an imp back without its image when the backup holds no copy of it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    images: [],
  }));

  const restored = await backups.restoreBackup({ name: 'dev', as: 'copy' });
  const copy = await readImpByName(ctx.db, 'copy');

  expect([restored.imps.map((imp) => imp.name), copy?.state, copy?.imageName]).toStrictEqual([
    ['copy'],
    'stopped',
    'image-base',
  ]);

  expect(restored.failed).toStrictEqual([
    { imp: 'image-base', reason: 'image image-base: the backup holds no copy of it' },
  ]);
});

test('#runScheduled prunes and checks on the first scheduled run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runScheduled();

  expect(ctx.restic.calls).toStrictEqual([
    'unlock',
    'backup',
    'forget',
    'unlock',
    'prune',
    'unlock',
    'check',
  ]);
});

test('#runScheduled runs nothing before the interval has passed', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(30 * 60 * 1000);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);
});

test('#runScheduled backs up without a prune or a check once the interval has passed', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(60 * 60 * 1000);

  const lines = captureImpdLogs();

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual(['unlock', 'backup', 'forget']);

  expect(lines).toContainEqual(
    expect.stringMatching(/^INFO impd\.backup snap2: 1 imps, 10 bytes added in \d+ms$/v),
  );
});

test('#runScheduled logs a failed weekly check loudly and reports it in the status', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 2));

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.restic.state.failCheck = true;

  ctx.advance(7 * 24 * 60 * 60 * 1000);

  await backups.runScheduled();

  const status = await backups.readStatus();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([
    'unlock',
    'backup',
    'forget',
    'unlock',
    'prune',
    'unlock',
    'check',
  ]);

  expect(ctx.backupLogs).toContain(
    'ERROR impd.backup CHECK FAILED, the repository may be damaged: Fatal: pack 9f2c: ciphertext verification failed',
  );

  expect(status.lastCheck?.error).toContain('ciphertext verification failed');

  expect(status.points).toStrictEqual([
    { id: expect.toBeString(), time: new Date('2026-10-02T00:00:00Z'), imps: ['dev'] },
    { id: expect.toBeString(), time: new Date('2026-10-09T00:00:00Z'), imps: ['dev'] },
  ]);
});

test('#runScheduled tries a prune that met a lock again on the next tick, not the next run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    new ResticError(
      'restic prune exited 11: unable to create lock in backend: repository is already locked exclusively by PID 7 on imp-host by root (UID 0, GID 0)',
      11,
    ),
  );

  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  const status = await backups.readStatus();

  expect(ctx.backupLogs).toContain(
    'ERROR impd.backup PRUNE FAILED: restic prune exited 11: unable to create lock in backend: repository is already locked exclusively by PID 7 on imp-host by root (UID 0, GID 0)',
  );

  expect(ctx.restic.calls.slice(before)).toStrictEqual(['unlock', 'prune']);
  expect(status.lastPruneAt).toBeValidDate();
});

test('#runScheduled runs nothing on the tick after a prune it tried again succeeded', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    new ResticError('restic prune exited 11: unable to create lock in backend', 11),
  );

  await backups.runScheduled();

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);
});

test('#runScheduled stops trying a prune again after six in a row meet a lock', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    ...Array.from(
      { length: 7 },
      () => new ResticError('restic prune exited 11: unable to create lock in backend', 11),
    ),
  );

  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  for (let tick = 0; tick < 6; tick += 1) {
    ctx.advance(5 * 60 * 1000);

    await backups.runScheduled();
  }

  expect(ctx.restic.calls.slice(before).filter((call) => call === 'prune')).toHaveLength(5);
});

test('#runScheduled starts a new series of prune tries with the next run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    ...Array.from(
      { length: 7 },
      () => new ResticError('restic prune exited 11: unable to create lock in backend', 11),
    ),
  );

  await backups.runScheduled();

  for (let tick = 0; tick < 6; tick += 1) {
    ctx.advance(5 * 60 * 1000);

    await backups.runScheduled();
  }

  const before = ctx.restic.calls.length;

  ctx.advance(60 * 60 * 1000);

  await backups.runScheduled();

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  const status = await backups.readStatus();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([
    'unlock',
    'backup',
    'forget',
    'unlock',
    'prune',
    'unlock',
    'prune',
  ]);

  expect(status.lastPruneAt).toBeValidDate();
});

test('#runScheduled leaves a prune that failed for another reason to the next run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    new ResticError('restic prune exited 1: Fatal: bucket full', 1),
  );

  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);
});

test('#runScheduled prunes again with the next run after a prune failed for another reason', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  ctx.restic.state.pruneErrors.push(
    new ResticError('restic prune exited 1: Fatal: bucket full', 1),
  );

  await backups.runScheduled();

  const before = ctx.restic.calls.length;

  ctx.advance(60 * 60 * 1000);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([
    'unlock',
    'backup',
    'forget',
    'unlock',
    'prune',
  ]);
});

test('#runBackup leaves an imp being created out of the run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const image = await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  const run = await backups.runBackup();

  expect(run.imps).toStrictEqual([]);
  expect(run.skipped).toStrictEqual([{ name: 'dev', reason: 'being created' }]);
});

test('#runBackup leaves out an imp another job holds, without waiting on it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'a' });

  const dev = await ctx.imps.createImp({ name: 'dev' });

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const holding = ctx.imps.withImp({ id: dev.id, by: 'impd' }, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(dev.id)).toBeTrue();
  });

  const run = await backups.runBackup();

  gate.resolve();

  await holding;

  expect(run.imps).toStrictEqual(['a']);
  expect(run.skipped).toStrictEqual([{ name: 'dev', reason: 'busy with another job' }]);
  expect(ctx.backupLogs).toContain('INFO impd.backup imp=dev left out: busy with another job');
});

test('#runBackup leaves out an imp that is moving to another host, without waiting on it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'a' });

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await updateImpMove(ctx.db, dev.id, 'sending');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork);

  expect(run.imps).toStrictEqual(['a']);
  expect(run.skipped).toStrictEqual([{ name: 'dev', reason: 'busy with another job' }]);

  expect(manifest.skipped).toStrictEqual([
    { id: dev.id, project: null, name: 'dev', why: 'busy with another job' },
  ]);
});

test('#runBackup leaves out an imp replaced under its name since the run began', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const freezing = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();

  ctx.freezer.freeze = () => {
    freezing.resolve();

    return replaced.promise;
  };

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const backup = backups.runBackup();

  const first = await Promise.race([freezing.promise, backup]);

  invariant(first === undefined, 'The backup finished before freezing the running imp');

  try {
    await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

    await ctx.imps.createImp({ name: 'dev' });
  } finally {
    replaced.resolve();

    // Drain the backup before teardown even if replacement failed. Preserve
    // the replacement error, or propagate the backup error below.
    await Promise.allSettled([backup]);
  }

  const run = await backup;

  expect(ctx.backupLogs.filter((line) => line.includes('nested wait'))).toStrictEqual([]);
  expect(run.imps).toStrictEqual(['a']);
  expect(run.skipped).toStrictEqual([{ name: 'dev', reason: 'removed since the run began' }]);

  expect(ctx.backupLogs).toContain(
    'WARNING impd.backup imp=dev left out: removed since the run began',
  );
});

test('#runBackup puts no secret, key, password or token of the host in a backup', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });

  await seedGrant(ctx, 'dev', 'gh');

  mkdirSync(join(ctx.dataDir, 'tls'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'tls', 'account.json'), 'acme-account-key-text');
  writeFileSync(join(ctx.dataDir, 'restic-password'), 'restic-password-text');
  writeFileSync(join(ctx.dataDir, 'token'), 'api-token-text');

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);

  const files = readdirSync(snapshotDir, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );

  const texts = files
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
    .join('\n');

  expect(files.map((entry) => join(entry.parentPath, entry.name))).not.toSatisfyAny(
    (path: string) =>
      /secrets|broker|tls|password|token|db\.sqlite/v.test(path.slice(snapshotDir.length)),
  );

  expect(texts).not.toMatch(
    /ghp_never_backed_up|acme-account-key-text|restic-password-text|api-token-text|PRIVATE KEY/v,
  );
});

test('#runBackup records an imp’s grants by secret name only', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });

  await seedGrant(ctx, 'dev', 'gh');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect(imp?.copy.parts.grants).toStrictEqual({
    grants: ['gh'],
    filteredGrants: [],
    scopedGrants: [],
  });
});

test('#runBackup records a filtered grant apart from the grants of the whole host', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await seedGrant(ctx, 'dev', 'gh', {
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  await seedGrant(ctx, 'dev', 'npm');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect(imp?.copy.parts.grants).toStrictEqual({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'], paths: ['/repos/**'] } }],
    scopedGrants: [],
  });
});

test('#restoreBackup restores a filtered grant with its filter', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await seedGrant(ctx, 'dev', 'gh', {
    filter: { methods: ['GET'] },
  });

  await seedGrant(ctx, 'dev', 'npm');

  await backups.runBackup();
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([
    { secret: 'gh', filter: { methods: ['GET'] }, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ]);
});

test('#runBackup records a scoped grant in scopedGrants only, with its secret’s binding', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect(imp?.copy.parts.grants).toStrictEqual({
    grants: [],
    filteredGrants: [],
    scopedGrants: [
      {
        secret: 'app',
        filter: { methods: ['GET'] },
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
        clientId: 'Iv1.fakeclient',
        permissions: { contents: 'read', issues: 'write' },
        repoPins: null,
      },
    ],
  });
});

test('#runBackup leaves a github-app grant with no scope out of every grant list', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  // the state the upgrade to owner-named scopes leaves: a github-app grant with no scope
  await seedUncheckedGrant(ctx, 'dev', 'app', { filter: undefined, scope: null });

  const run = await scoped.backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect(imp?.copy.parts.grants).toStrictEqual({
    grants: [],
    filteredGrants: [],
    scopedGrants: [],
  });
});

test('#restoreBackup restores a scoped grant with its scope and filter', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await scoped.backups.runBackup();

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(result.skippedGrants).toStrictEqual([]);

  expect(grants).toStrictEqual([
    {
      secret: 'app',
      filter: { methods: ['GET'] },
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    },
  ]);
});

test('#restoreBackup keeps the repo IDs a scoped grant has seen', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await revokeGrant(ctx, 'dev', 'app');

  await seedUncheckedGrant(ctx, 'dev', 'app', {
    filter: undefined,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    repoPins: [{ name: 'octo-org/widgets', id: 1000 }],
  });

  await scoped.backups.runBackup();
  await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });

  const back = await readImpByName(ctx.db, 'back');

  invariant(back);

  const row = await ctx.db
    .selectFrom('grants')
    .select('repo_pins')
    .where('imp_id', '=', back.id)
    .executeTakeFirstOrThrow();

  expect(row.repo_pins).toBe('[["octo-org/widgets",1000]]');
});

test('#restoreBackup skips a scoped grant, and says so, when the secret is of another App', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await scoped.backups.runBackup();

  // the new App keeps the same key, so only its client ID differs
  ctx.github.apps.seed({ clientID: 'Iv1.otherclient' });

  await scoped.addApp('Iv1.otherclient', { replace: true, rebind: true });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('client ID') },
  ]);
});

test('#restoreBackup skips a scoped grant, and says so, when its scope holds a field it does not know', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotID, 'manifest.json');

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID));

  writeFileSync(
    manifestPath,
    readFileSync(manifestPath, 'utf8').replace(
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"]}',
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"],"paths":["src/**"]}',
    ),
  );

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('does not know') },
  ]);
});

test('#restoreBackup skips a scoped grant when the secret has another permission set', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await scoped.backups.runBackup();

  await ctx.secrets.addSecret({
    name: 'app',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: {
      clientID: 'Iv1.fakeclient',
      permissions: { contents: 'write', issues: 'write' },
    },
    replace: true,
    rebind: true,
  });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });

  expect(result.skippedGrants).toHaveLength(1);
});

test('#restoreBackup skips a grant without a scope, and says so, when its secret is now a github-app secret', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await revokeGrant(ctx, 'dev', 'app');

  await ctx.secrets.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'deploy');

  await scoped.backups.runBackup();

  await revokeGrant(ctx, 'dev', 'deploy');

  await ctx.secrets.removeSecret('deploy');

  await ctx.secrets.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'deploy', reason: expect.toInclude('needs a scope') },
  ]);
});

test('#restoreBackup skips, and says so, a grant from a manifest before scopes when its secret is a github-app secret', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await revokeGrant(ctx, 'dev', 'app');

  await ctx.secrets.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'deploy');

  const run = await scoped.backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    imps: manifest.imps.map((imp) => {
      const { grantsScoped: _dropped, scopedGrants: _alsoDropped, ...older } = imp;

      return older;
    }),
  }));

  await revokeGrant(ctx, 'dev', 'deploy');

  await ctx.secrets.removeSecret('deploy');

  await ctx.secrets.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: { clientID: 'Iv1.fakeclient' },
  });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'deploy', reason: expect.toInclude('needs a scope') },
  ]);
});

test('#restoreBackup skips, and says so, a scoped grant from a manifest whose scope names no owner', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotID, 'manifest.json');

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID));

  writeFileSync(
    manifestPath,
    readFileSync(manifestPath, 'utf8').replace(
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"]}',
      '"scope":{"kind":"github-app","repositories":["widgets"]}',
    ),
  );

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('names no owner') },
  ]);
});

test("#restoreBackup leaves out a grant whose limit it can't read, and keeps the others", async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.secrets.addSecret({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await seedGrant(ctx, 'dev', 'gh', { filter: { methods: ['GET'] } });
  await seedGrant(ctx, 'dev', 'npm', { filter: { methods: ['GET'] } });

  const run = await backups.runBackup();

  // a release with a limit of its own wrote the grant of gh
  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    imps: manifest.imps.map((imp) => ({
      ...imp,
      filteredGrants: imp.filteredGrants.map((grant) =>
        grant.secret === 'gh'
          ? { secret: 'gh', filter: { methods: ['GET'], hours: ['09-17'] } }
          : grant,
      ),
    })),
  }));

  const result = await backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect({ grants, skipped: result.skippedGrants }).toStrictEqual({
    grants: [{ secret: 'npm', filter: { methods: ['GET'] }, scope: null }],
    skipped: [{ imp: 'back', secret: 'gh', reason: expect.toInclude('does not know') }],
  });
});

test('#restoreBackup regrants a restored imp by name and skips a secret that is gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.secrets.addSecret({ name: 'npm-old', kind: 'npm', value: 'npm_value' });

  await seedGrant(ctx, 'dev', 'gh');
  await seedGrant(ctx, 'dev', 'npm-old');

  await backups.runBackup();
  await ctx.secrets.removeSecret('npm-old');

  const result = await backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await listGrants(ctx, 'back');

  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'npm-old', reason: expect.toInclude('npm-old') },
  ]);
});

test('#restoreBackup restores an imp’s egress policy and its allow list', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  await ctx.client.imps.setPolicy({
    name: 'dev',
    policy: { mode: 'box', allow: ['github.com', '*.npmjs.org'] },
  });

  await backups.runBackup();
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const policy = await ctx.client.imps.policy({ name: 'back' });

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com', '*.npmjs.org'] });
});

test('#runBackup records the networks an imp is on in the manifest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.join({ network: 'lab', name: 'dev' });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const [imp] = parseBackupManifest(JSON.parse(manifestText), ctx.impd.backupWork).imps;

  expect(imp?.copy.parts['network-policy']?.networks).toStrictEqual(['lab']);
});

test('#restoreBackup puts a restored imp back on its networks, made again when gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.client.networks.create({ name: 'lab' });
  await ctx.client.networks.join({ network: 'lab', name: 'dev' });
  await backups.runBackup();
  await ctx.client.networks.remove({ name: 'lab' });
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const restored = await ctx.impd.networks.listNetworks(() => true);

  expect(restored.map((network) => [network.name, network.imps])).toStrictEqual([
    ['lab', ['back']],
  ]);
});

test('#restoreBackup restores an egress policy this impd cannot read as none, never more open', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    imps: [{ ...manifest.imps[0], egressPolicy: 'granted-only' }],
  }));

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const policy = await ctx.client.imps.policy({ name: 'back' });

  expect(policy).toStrictEqual({ mode: 'none', allow: [] });

  expect(ctx.backupLogs).toContain(
    'WARNING impd.backup imp=back unknown egress policy "granted-only"; imported as none',
  );
});

test('#restoreBackup restores one file at a time and leaves none behind', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);
  await runArtifactRetention(ctx);

  const before = ctx.restic.restores.length;

  await backups.restoreBackup({ name: 'dev' });

  expect(ctx.restic.restores.slice(before)).toStrictEqual([
    `imps/${dev.id}/checkpoints/cp-one`,
    `imps/${dev.id}/disk`,
  ]);

  expect(readdirSync(join(ctx.dataDir, 'backup', 'restore'))).toStrictEqual([]);
});

test('#runScheduled ends the backoff of a failed scheduled run after a manual run that succeeds', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  ctx.restic.state.failBackup = true;

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  expect(ctx.restic.readSnapshots()).toBeEmpty();

  ctx.restic.state.failBackup = false;

  ctx.advance(60 * 1000);

  await backups.runBackup();

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60_000);

  await backups.runScheduled();

  ctx.advance(55 * 60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.readSnapshots()).toHaveLength(1);
  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);

  ctx.advance(1);

  await backups.runScheduled();

  expect(ctx.restic.readSnapshots()).toHaveLength(2);
  expect(ctx.restic.calls.slice(before)).toStrictEqual(['unlock', 'backup', 'forget']);
});

test('#runScheduled waits twice as long after each failed scheduled run, up to the interval', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  const start = ctx.now();
  const attempts: Record<'backup' | 'check', number[]> = { backup: [], check: [] };

  ctx.restic.state.failBackup = true;

  ctx.restic.state.onCommand = (command) => {
    attempts[command].push((ctx.now() - start) / 60_000);

    return Promise.resolve();
  };

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  const first = ctx.restic.calls.length;

  ctx.advance(4 * 60_000);

  await backups.runScheduled();

  ctx.advance(60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(first)).toStrictEqual([]);

  ctx.advance(1);

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  const second = ctx.restic.calls.length;

  ctx.advance(9 * 60_000);

  await backups.runScheduled();

  ctx.advance(60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(second)).toStrictEqual([]);

  ctx.advance(1);

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  const third = ctx.restic.calls.length;

  ctx.advance(20 * 60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(third)).toStrictEqual([]);

  ctx.advance(1);

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  const fourth = ctx.restic.calls.length;

  ctx.advance(40 * 60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(fourth)).toStrictEqual([]);

  ctx.advance(1);

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  const fifth = ctx.restic.calls.length;

  ctx.advance(59 * 60_000);

  await backups.runScheduled();

  ctx.advance(60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(fifth)).toStrictEqual([]);

  ctx.advance(1);

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  expect(attempts.backup).toStrictEqual([0, 5, 15, 35, 75, 135]);
  expect(ctx.restic.readSnapshots()).toBeEmpty();
});

test('#runScheduled waits the whole interval again after a scheduled run that succeeds past a failure', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  ctx.restic.state.failBackup = true;

  await expect(backups.runScheduled()).rejects.toThrowWithMessage(Error, /bucket full/u);

  expect(ctx.restic.readSnapshots()).toBeEmpty();

  ctx.restic.state.failBackup = false;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  expect(ctx.restic.readSnapshots()).toHaveLength(1);

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60_000);

  await backups.runScheduled();

  ctx.advance(25 * 60_000);

  await backups.runScheduled();

  ctx.advance(30 * 60_000 - 1);

  await backups.runScheduled();

  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);

  ctx.advance(1);

  await backups.runScheduled();

  expect(ctx.restic.readSnapshots()).toHaveLength(2);
  expect(ctx.restic.calls.slice(before)).toStrictEqual(['unlock', 'backup', 'forget']);
});

test('#listWarnings says that another process has the repository, and never what restic said', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    restic: {
      ...ctx.restic.restic,
      setupRepository: () =>
        Promise.reject(new ResticError('s3:bucket.test is locked by PID 7 on birch', 11)),
    },
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  await backups.runScheduled().catch(() => {});

  ctx.advance(2 * 3600 * 1000);

  expect(backups.listWarnings()).toStrictEqual([
    {
      code: 'BACKUP_OVERDUE',
      message:
        'BACKUP_OVERDUE: no backup has worked for 2 intervals; the last run failed with REPOSITORY_LOCKED; the daemon log says why',
    },
  ]);
});

test('#runBackup records the blocks each disk file holds in the manifest, not its apparent size', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'one');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps[0]?.disk.usedBytes).toBeWithin(1, 1024 ** 2);
  expect(manifest.imps[0]?.files[0]?.usedBytes).toBeWithin(1, 1024 ** 2);
});

test('#restoreBackup holds disk room for a restored image and for each restored file', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'one');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));
  const [recorded] = manifest.imps;

  invariant(recorded);

  const [checkpoint] = recorded.files;

  invariant(checkpoint);

  const usedBytes = recorded.disk.usedBytes;
  const checkpointUsedBytes = checkpoint.usedBytes;

  const fresh = await startTestImpd(ctx.stack);

  const freshRestic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) });

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: freshRestic.restic,
    now: ctx.now,
  });

  const seen: { directory: string; pendingBytes: number }[] = [];

  freshRestic.state.onRestore = async (directory) => {
    const status = await fresh.diskBudget.readStatus();

    seen.push({ directory, pendingBytes: status.pendingBytes });
  };

  await freshBackups.restoreBackup({ name: 'dev' });

  expect(seen).toStrictEqual([
    {
      directory: 'images/base',
      pendingBytes: expect.toSatisfy((bytes: number) => bytes > 0),
    },

    { directory: dirname(checkpoint.path), pendingBytes: 2 * checkpointUsedBytes },
    { directory: dirname(recorded.disk.path), pendingBytes: 2 * usedBytes },
  ]);
});

test('#restoreBackup grants a restored imp against the secret as it is now', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'gh');

  await backups.runBackup();

  await ctx.secrets.addSecret({
    name: 'gh',
    kind: 'custom',
    value: 'ghp_other',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const back = await readImpByName(ctx.db, 'back');
  const secret = await readStoredSecret(ctx.db, 'gh');

  invariant(back);
  invariant(secret);

  const rows = await ctx.db.selectFrom('grants').selectAll().execute();
  const isGranted = await ctx.secrets.isGranted(back.id, 'api.github.com');

  expect(rows).toStrictEqual([
    {
      imp_id: back.id,
      secret_name: 'gh',
      secret_generation: secret.generation,
      filter: null,
      scope: null,
      repo_pins: null,
    },
  ]);

  expect(isGranted).toBeTrue();
});

test('#restoreBackup grants a restored imp so that a token’s list entry from before a rebind cannot revoke it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'gh');

  const made = await createToken(
    ctx.tokens,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['back*'],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  await backups.runBackup();

  await ctx.secrets.addSecret({
    name: 'gh',
    kind: 'custom',
    value: 'ghp_other',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  await expect(
    ctx.buildClient(made.secret).grants.remove({ name: 'back', secret: 'gh' }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'not_grantable' },
  });
});

test('#restoreBackup leaves the host’s imps, secrets and grants as they were when a restore fails', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'gh');

  const run = await backups.runBackup();

  await runArtifactRetention(ctx);

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  const holdsBefore = await ctx.db.selectFrom('file_holds').selectAll().execute();

  const impsBefore = await ctx.db
    .selectFrom('imps')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();

  const secretsBefore = await ctx.db.selectFrom('secrets').selectAll().execute();
  const grantsBefore = await ctx.db.selectFrom('grants').selectAll().execute();

  rmSync(join(ctx.repoDir, run.snapshotID, manifest.imps[0]?.disk.path ?? ''));

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow('ENOENT');

  const impsAfter = await ctx.db
    .selectFrom('imps')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();

  const secretsAfter = await ctx.db.selectFrom('secrets').selectAll().execute();
  const grantsAfter = await ctx.db.selectFrom('grants').selectAll().execute();
  const holdsAfter = await ctx.db.selectFrom('file_holds').selectAll().execute();

  expect(ctx.restic.restores).toStrictEqual([`imps/${dev.id}/disk`]);
  expect(impsAfter).toStrictEqual(impsBefore);
  expect(secretsAfter).toStrictEqual(secretsBefore);
  expect(grantsAfter).toStrictEqual(grantsBefore);
  expect(holdsAfter).toStrictEqual(holdsBefore);
});

test('#runBackup puts no file of an imp created with backup off in the snapshot', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });
  const chat = await ctx.imps.createImp({ name: 'chat', isBackedUp: false });

  writeFileSync(buildImpPaths(ctx.dataDir, chat.id).disk, 'transcript-in-plain-text');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-chat', impId: chat.id }));

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);

  const files = readdirSync(snapshotDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(snapshotDir.length));

  const texts = files.map((file) => readFileSync(join(snapshotDir, file), 'latin1')).join('\n');

  expect(files).toContain(`/${BACKUP_TREE.buildDisk(dev.id)}`);
  expect(files).not.toSatisfyAny((file: string) => file.includes(chat.id));
  expect(texts).not.toInclude('transcript-in-plain-text');
});

test('#runBackup names an imp created with backup off in the run, with why, in the tags and in the manifest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });
  const chat = await ctx.imps.createImp({ name: 'chat', isBackedUp: false });
  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));
  const [snapshot] = ctx.restic.readSnapshots();

  expect(run.imps).toStrictEqual(['dev']);
  expect(run.skipped).toStrictEqual([]);
  expect(run.excluded).toStrictEqual([{ name: 'chat', reason: 'created with backup off' }]);
  expect(manifest.imps.map((imp) => imp.id)).toStrictEqual([dev.id]);
  expect(manifest.excluded).toStrictEqual([{ id: chat.id, project: null, name: 'chat' }]);

  expect(snapshot?.tags).toStrictEqual([
    'imp-backup',
    expect.stringMatching(/^run=/v),
    'imp=dev',
    'excluded=chat',
  ]);
});

test('#restoreBackup rejects a restore of an imp created with backup off as PRECONDITION_FAILED, with why', async () => {
  const ctx = await setupTest();

  ctx.setClock(Date.UTC(2026, 9, 2));

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'chat', isBackedUp: false });

  const run = await backups.runBackup();

  await withNamedImp(ctx.db, 'chat', ctx.imps.destroyImp);

  await expect(backups.restoreBackup({ name: 'chat' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `imp chat is left out of backups (created with backup off): backup ${run.snapshotID} (2026-10-02T00:00:00.000Z) holds none of its files`,
  });
});

test('#restoreBackup refuses a project imp that the newest backup leaves out, not restoring an older copy', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const older = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: older.id, by: 'impd' });

  const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });

  await backups.runBackup();
  await ctx.imps.destroyImp({ id: newer.id, by: 'impd' });

  await expect(backups.restoreBackup({ name: 'forge/web' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
  });
});

test('#restoreBackup restores an imp with no project from an older backup when the newest leaves out a namesake in a project', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const plain = await ctx.imps.createImp({ name: 'web' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await withNamedImp(ctx.db, 'web', ctx.imps.destroyImp);

  await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });
  await backups.runBackup();
  await backups.restoreBackup({ name: 'web' });

  const found = await readImpByRef(ctx.db, { kind: 'name', project: null, name: 'web' });

  expect(found?.id).toBe(plain.id);
});

test.each(['forge/web', 'web'])(
  '#restoreBackup refuses %s when the newest backup leaves out an imp of that name by name alone, not restoring an older copy',
  async (reference) => {
    const ctx = await setupTest();

    const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

    await ctx.createTestImage('base');

    writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

    const older = await ctx.imps.createImp({ name: 'web', project: 'forge' });

    await backups.runBackup();

    ctx.advance(60 * 60 * 1000);

    await ctx.imps.destroyImp({ id: older.id, by: 'impd' });

    const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });
    const run = await backups.runBackup();

    writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }));

    await ctx.imps.destroyImp({ id: newer.id, by: 'impd' });

    await expect(backups.restoreBackup({ name: reference })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `backup ${run.snapshotID} (2026-10-02T01:00:00.000Z) leaves out an imp named web (created with backup off) without recording its project, so it may be ${reference}; restore it --at a time before that backup`,
    });
  },
);

test('#restoreBackup restores a project imp that a backup holds beside a namesake it leaves out by name alone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const studio = await ctx.imps.createImp({ name: 'cache', project: 'studio' });

  await ctx.imps.createImp({ name: 'cache', isBackedUp: false });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
  }));

  await ctx.imps.destroyImp({ id: studio.id, by: 'impd' });

  const restored = await backups.restoreBackup({ name: 'studio/cache' });

  expect(restored.imps).toStrictEqual([
    expect.objectContaining({ id: studio.id, name: 'cache', project: 'studio' }),
  ]);
});

test('#restoreBackup refuses a plain name that a backup leaves out by name alone beside a held project namesake', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'cache', project: 'studio' });

  const plain = await ctx.imps.createImp({ name: 'cache', isBackedUp: false });
  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
  }));

  await ctx.imps.destroyImp({ id: plain.id, by: 'impd' });

  await expect(backups.restoreBackup({ name: 'cache' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `backup ${run.snapshotID} (2026-10-02T00:00:00.000Z) leaves out an imp named cache (created with backup off) without recording its project, so it may be cache; restore it --at a time before that backup`,
  });
});

test('#restoreBackup restores a project imp from an older backup when the newest leaves out a namesake by name alone and its database copy says which', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });
  await ctx.imps.createImp({ name: 'web', isBackedUp: false });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
  }));

  const restored = await backups.restoreBackup({ name: 'forge/web' });

  expect(restored.imps).toStrictEqual([
    expect.objectContaining({ id: forge.id, name: 'web', project: 'forge' }),
  ]);
});

test('#restoreBackup refuses the imp that the newest backup leaves out by name alone, as its database copy says', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: forge.id, by: 'impd' });

  const plain = await ctx.imps.createImp({ name: 'web', isBackedUp: false });
  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
  }));

  await ctx.imps.destroyImp({ id: plain.id, by: 'impd' });

  await expect(backups.restoreBackup({ name: 'web' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `imp web is left out of backups (created with backup off): backup ${run.snapshotID} (2026-10-02T01:00:00.000Z) holds none of its files`,
  });
});

test('#restoreBackup restores a destroyed imp by its ID when a newer backup leaves out a namesake by name alone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const older = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();

  ctx.advance(60 * 60 * 1000);

  await ctx.imps.destroyImp({ id: older.id, by: 'impd' });

  const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });
  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
  }));

  await ctx.imps.destroyImp({ id: newer.id, by: 'impd' });

  const restored = await backups.restoreBackup({ name: older.id });

  expect(restored.imps).toStrictEqual([
    expect.objectContaining({ id: older.id, name: 'web', project: 'forge' }),
  ]);
});

test('#restoreBackup lists an imp created with backup off as not restorable, with why, in a restore of all imps', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.createImp({ name: 'chat', isBackedUp: false });
  await backups.runBackup();

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);
  await withNamedImp(ctx.db, 'chat', ctx.imps.destroyImp);

  const restored = await backups.restoreBackup({ all: true });

  expect(restored.imps.map((imp) => imp.name)).toStrictEqual(['dev']);

  expect(restored.notRestorable).toStrictEqual([
    { imp: 'chat', reason: 'created with backup off' },
  ]);
});

test('#runBackup puts the database copy, with the named tokens, in the snapshot with the database setting on', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  await createToken(
    ctx.tokens,
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);

  const copy = new Database(join(snapshotDir, 'database', 'impd.sqlite'), { readonly: true });

  onTestFinished(() => {
    copy.close();
  });

  const manifestText = readFileSync(join(snapshotDir, 'manifest.json'), 'utf8');

  expect(readdirSync(snapshotDir)).toIncludeSameMembers([
    'database',
    'images',
    'imps',
    'manifest.json',
  ]);

  expect(copy.query('SELECT name FROM tokens').all()).toStrictEqual([{ name: 'agent' }]);

  expect(BackupManifestSchema.parse(JSON.parse(manifestText)).database).toStrictEqual({
    path: 'database/impd.sqlite',
    sizeBytes: statSync(join(snapshotDir, 'database', 'impd.sqlite')).size,
  });
});

test('#runBackup puts no secret value, key, password or root token in a backup with the database copy', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });

  await seedGrant(ctx, 'dev', 'gh');

  const made = await createToken(
    ctx.tokens,
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  mkdirSync(join(ctx.dataDir, 'tls'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'tls', 'account.json'), 'acme-account-key-text');
  writeFileSync(join(ctx.dataDir, 'restic-password'), 'restic-password-text');
  writeFileSync(join(ctx.dataDir, 'token'), 'api-token-text');

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);

  const files = readdirSync(snapshotDir, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );

  const texts = files
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
    .join('\n');

  const [, tokenSecret] = made.secret.split('.');

  invariant(tokenSecret !== undefined && tokenSecret !== '');

  // a failure names what leaked, and never prints it
  const leaked = Object.entries({
    secret: 'ghp_never_backed_up',
    'ACME key': 'acme-account-key-text',
    'restic password': 'restic-password-text',
    'root token': 'api-token-text',
    'private key': 'PRIVATE KEY',
    token: tokenSecret,
  }).flatMap(([name, text]) => (texts.includes(text) ? [name] : []));

  expect(files.map((entry) => join(entry.parentPath, entry.name))).not.toSatisfyAny(
    (path: string) => /secrets|broker|tls|password|token/v.test(path.slice(snapshotDir.length)),
  );

  expect(leaked).toStrictEqual([]);
});

test('#runBackup holds three times the size of the database while it writes the copy', async () => {
  const ctx = await setupTest();

  const held: number[] = [];

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
    diskBudget: {
      requireRoom: (bytes) => ctx.diskBudget.requireRoom(bytes),
      withRoom: async (bytes, task) => {
        const databaseBytes = await readDatabaseBytes(ctx.db);

        held.push(bytes / databaseBytes);

        return ctx.diskBudget.withRoom(bytes, task);
      },
    },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  expect(held).toStrictEqual([3]);
});

test('#runBackup takes the database copy out of the next snapshot once the setting is off', async () => {
  const ctx = await setupTest();

  const withCopy = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  const withoutCopy = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: false }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await withCopy.runBackup();

  const run = await withoutCopy.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotID);
  const manifestText = readFileSync(join(snapshotDir, 'manifest.json'), 'utf8');

  expect(readdirSync(snapshotDir)).toIncludeSameMembers(['images', 'imps', 'manifest.json']);
  expect(BackupManifestSchema.parse(JSON.parse(manifestText)).database).toBeNull();
});

test('#restoreBackup brings back the named tokens, the secrets and the grants on a fresh host', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'gh');

  const made = await createToken(
    ctx.tokens,
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  const run = await backups.runBackup();
  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  const lines = captureImpdLogs();

  const restored = await freshBackups.restoreBackup({ all: true });
  const grants = await listGrants(fresh, 'dev');

  expect(restored.database).toStrictEqual({ tokens: ['agent'], secrets: ['gh'], skipped: [] });
  expect(restored.skippedGrants).toStrictEqual([]);

  expect(fresh.tokens.authenticate(made.secret)).toMatchObject({
    display: 'agent',
    grants: [{ scope: 'exec', on: { names: ['dev'] } }],
  });

  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);

  expect(lines).toContain(
    `INFO impd.backup restored 1 tokens and 1 secrets from ${run.snapshotID}`,
  );
});

test('#restoreBackup brings a run back on an empty host with its templates, secrets and tokens, and names each imp that the run skipped', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  await ctx.client.templates.create({ imp: 'dev', name: 'tools' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await seedGrant(ctx, 'dev', 'gh');

  const made = await createToken(
    ctx.tokens,
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  const busy = await ctx.imps.createImp({ name: 'pipeline', project: 'forge' });

  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const holding = ctx.imps.tryWithImp(busy.id, () => gate.promise);

  await waitFor(() => {
    expect(ctx.imps.isImpBusy(busy.id)).toBeTrue();
  });

  await backups.runBackup();

  gate.resolve();

  await holding;

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  const restored = await freshBackups.restoreBackup({ all: true });
  const template = await readImageByName(fresh.db, 'tools');
  const grants = await listGrants(fresh, 'dev');
  const imp = await readImpByName(fresh.db, 'dev');

  expect(imp?.imageName).toBe('base');

  expect(restored).toMatchObject({
    imps: [{ name: 'dev', project: null }],
    failed: [],
    skippedGrants: [],
    database: { tokens: ['agent'], secrets: ['gh'], skipped: [] },
    notRestorable: [
      {
        imp: 'forge/pipeline',
        reason:
          'the run skipped it (busy with another job); restore it by name to use an older backup that has it',
      },
    ],
  });

  expect(template).toMatchObject({ source: 'imp', sourceImpID: dev.id });
  expect(fresh.tokens.authenticate(made.secret)).toMatchObject({ display: 'agent' });
  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
});

test('#restoreBackup holds the size of a version 1 backup’s database copy while it restores the copy', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();
  const fresh = await startTestImpd(ctx.stack);

  const freshRestic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) });

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: freshRestic.restic,
    now: ctx.now,
  });

  const seen: { directory: string; pendingBytes: number }[] = [];

  freshRestic.state.onRestore = async (directory) => {
    const status = await fresh.diskBudget.readStatus();

    seen.push({ directory, pendingBytes: status.pendingBytes });
  };

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID));

  await freshBackups.restoreBackup({ all: true });

  const copyBytes = statSync(join(ctx.repoDir, run.snapshotID, 'database', 'impd.sqlite')).size;

  expect(seen).toPartiallyContain({ directory: 'database', pendingBytes: copyBytes });
});

test('#runBackup keeps a secret that is bound anew during the run as the old grants knew it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
    imps: {
      ...ctx.deps.imps,
      tryWithImp: async (id, work) => {
        const made = await ctx.deps.imps.tryWithImp(id, work);

        await ctx.secrets.addSecret({
          name: 'api',
          kind: 'custom',
          value: 'v2',
          rules: [buildMockBrokerRule({ host: 'new.example.com' })],
          replace: true,
          rebind: true,
        });

        return made;
      },
    },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  await ctx.secrets.addSecret({
    name: 'api',
    kind: 'custom',
    value: 'v1',
    rules: [buildMockBrokerRule({ host: 'old.example.com' })],
  });

  await seedGrant(ctx, 'dev', 'api');

  const before = await readStoredSecret(ctx.db, 'api');
  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotID, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  invariant(before);

  expect(manifest.hostParts['secrets']?.value).toMatchObject([
    { name: 'api', generation: before.generation, rules: [{ host: 'old.example.com' }] },
  ]);
});

test('#restoreBackup refuses a backup whose manifest names its database copy outside the backup', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  writeLegacySnapshot(join(ctx.repoDir, run.snapshotID), (manifest) => ({
    ...manifest,
    database: { file: '../../x/impd.sqlite', sizeBytes: 1 },
  }));

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await expect(backups.restoreBackup({ all: true })).rejects.toThrow(
    "the backup's manifest is not valid: database.file is not a path inside the backup",
  );
});

test('#restoreBackup restores a token’s grantable list on a fresh host, so the token still grants its secret', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const made = await createToken(
    ctx.tokens,
    {
      name: 'agent',
      scope: 'manage',
      imps: ['dev'],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  await freshBackups.restoreBackup({ all: true });
  await fresh.buildClient(made.secret).grants.add({ name: 'dev', secret: 'gh' });

  const grants = await listGrants(fresh, 'dev');

  expect(grants).toStrictEqual([{ secret: 'gh', filter: null, scope: null }]);
});

test('#restoreBackup brings back no token or secret in a restore of one imp from a backup with the database copy', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.secrets.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  await createToken(
    ctx.tokens,
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    backup: buildMockBackupConfig(),
    ...fresh.impd.backupWork,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
  });

  const restored = await freshBackups.restoreBackup({ name: 'dev' });
  const secrets = await fresh.secrets.listSecrets(() => true);

  expect(restored.database).toBeUndefined();
  expect(fresh.tokens.list()).toStrictEqual([]);
  expect(secrets).toStrictEqual([]);
});

test('#runBackup keeps the identity key and the host key out of a snapshot, a staged key as well', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.client.identity.stageKey({ at: new Date(Date.now() + 3_600_000) });

  const run = await backups.runBackup();

  const files = readdirSync(join(ctx.repoDir, run.snapshotID), {
    recursive: true,
    encoding: 'utf8',
  });

  expect(files.filter((file) => /\.pem$|identity/u.test(file))).toStrictEqual([]);
});

test('#runBackup that is cancelled uploads nothing, and no warning blames it', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  const controller = new AbortController();

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'dev' });

  // somebody cancels while the run copies its first imp
  ctx.freezer.freeze = () => {
    controller.abort(new Error('cancelled'));

    return Promise.resolve();
  };

  const cut = backups.runBackup({
    requireLive: () => Promise.resolve(),
    signal: controller.signal,
  });

  await expect(cut).rejects.toThrow('cancelled');

  ctx.advance(2 * 3600 * 1000);

  expect({
    snapshots: ctx.restic.readSnapshots(),
    warnings: backups.listWarnings(),
  }).toStrictEqual({
    snapshots: [],
    warnings: [
      {
        code: 'BACKUP_OVERDUE',
        message: 'BACKUP_OVERDUE: no backup has worked for 2 intervals; the daemon log says why',
      },
    ],
  });
});

test('#checkBackups that is cancelled reports no damage', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const backups = createBackupService({
    ...ctx.deps,
    restic: {
      ...ctx.restic.restic,
      check: () => {
        controller.abort(new Error('cancelled'));

        return Promise.reject(new Error('Fatal: context canceled'));
      },
    },
    backup: buildMockBackupConfig(),
  });

  const cut = backups.checkBackups('100%', {
    requireLive: () => Promise.resolve(),
    signal: controller.signal,
  });

  await expect(cut).rejects.toThrow('cancelled');

  const status = await backups.readStatus();

  expect({
    lastCheck: status.lastCheck,
    alarms: ctx.backupLogs.filter((line) => line.includes('CHECK FAILED')),
  }).toStrictEqual({ lastCheck: null, alarms: [] });
});

test('#checkBackups that is cancelled while it unlocks the repository reads nothing back', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const backups = createBackupService({
    ...ctx.deps,
    restic: {
      ...ctx.restic.restic,
      unlock: () => {
        controller.abort(new Error('cancelled'));

        return Promise.resolve();
      },
    },
    backup: buildMockBackupConfig(),
  });

  const cut = backups.checkBackups('100%', {
    requireLive: () => Promise.resolve(),
    signal: controller.signal,
  });

  await expect(cut).rejects.toThrow('cancelled');

  expect(ctx.restic.calls).toStrictEqual([]);
});

test('#restoreBackup that is cancelled while it unlocks the repository looks for no backup', async () => {
  const ctx = await setupTest();

  const controller = new AbortController();

  const backups = createBackupService({
    ...ctx.deps,
    restic: {
      ...ctx.restic.restic,
      unlock: () => {
        controller.abort(new Error('cancelled'));

        return Promise.resolve();
      },
      listSnapshots: () => Promise.reject(new Error('it listed the backups')),
    },
    backup: buildMockBackupConfig(),
  });

  const cut = backups.restoreBackup(
    { name: 'dev' },
    { requireLive: () => Promise.resolve(), signal: controller.signal },
  );

  await expect(cut).rejects.toThrow('cancelled');
});

test('#runBackup refuses a caller whose guard fails once it holds the backup lock, and freezes nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'dev' });

  const refused = backups.runBackup({
    requireLive: () => Promise.reject(toRefusalError(buildCredentialGoneRefusal())),
    signal: new AbortController().signal,
  });

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect([ctx.freezes, readdirSync(ctx.repoDir)]).toStrictEqual([[], []]);
});

test('#restoreBackup refuses a caller whose guard fails once it holds the backup lock, and restores nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const refused = backups.restoreBackup(
    { all: true },
    {
      requireLive: () => Promise.reject(toRefusalError(buildCredentialGoneRefusal())),
      signal: new AbortController().signal,
    },
  );

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('#checkBackups refuses a caller whose guard fails once it holds the backup lock, and checks nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const refused = backups.checkBackups(undefined, {
    requireLive: () => Promise.reject(toRefusalError(buildCredentialGoneRefusal())),
    signal: new AbortController().signal,
  });

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.restic.calls).toStrictEqual([]);
});
