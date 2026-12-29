import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import {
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
import { checkSessionImp, verifyImpIdentity } from '@impz/client/identity';
import { runCommand } from '@impz/process-bun';
import { network as testNetwork } from '@impz/shared/test-utils/network';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeGitHub } from '@zgeoff/testing/github';
import invariant from 'tiny-invariant';
import { createTemplateService } from '../../imps/images/template-service';
import { loadOrCreateIdentity } from '../../network/broker/identity/load-or-create-identity';
import { createNetworkService } from '../../network/networks/network-service';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { readSecret } from '../../platform/db/create-checked-grant';
import { readImageByName } from '../../platform/db/create-image';
import { createImp, listImps, readImpByName } from '../../platform/db/list-imps';
import { readImpByRef } from '../../platform/db/read-imp-by-ref';
import { writeGrant } from '../../platform/db/write-grant';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockBackupConfig } from '../../test-utils/imp-ops/build-mock-backup-config';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildStubRestic } from '../../test-utils/imp-ops/build-stub-restic';
import { seedLegacyCheckpoint } from '../../test-utils/imp-ops/seed-legacy-checkpoint';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { removeCheckedGrant } from '../../test-utils/platform/create-checked-grant';
import { createTestCatalog } from '../../test-utils/platform/create-test-catalog';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedAwakeUntil } from '../../test-utils/platform/seed-awake-until';
import { seedImageLastUsed } from '../../test-utils/platform/seed-image-last-used';
import { seedImageName } from '../../test-utils/platform/seed-image-name';
import { seedImpExposure } from '../../test-utils/platform/seed-imp-exposure';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { seedLegacyImageFiles } from '../../test-utils/vm/seed-legacy-image-files';
import { BACKUP_TREE, buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { BackupManifestSchema } from './backup-manifest';
import { buildBackupsOffError, createBackupService } from './backup-service';
import type { BackupServiceDeps } from './backup-service';
import { ResticError } from './restic';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const repoDir = mkdtempSync(join(tmpdir(), 'impd-restic-test-'));

  stack.defer(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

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
  });

  const github = createFakeGitHub();

  testNetwork.use(...github.handlers);

  const restic = buildStubRestic({ repoDir, now: () => new Date(host.now()) });
  const freezes: string[] = [];
  const backupLogs = captureImpdLogs();

  const deps: Omit<BackupServiceDeps, 'backup'> = {
    runCommand,
    dataDir: host.dataDir,
    db: host.db,
    openDatabase: openDatabaseFile,
    imps: host.imps,
    grants: host.broker,
    tokens: host.tokens,
    networks: createNetworkService({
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
    restic: restic.restic,
    now: host.now,
    freezer: {
      freeze: () => {
        freezes.push('freeze');

        return Promise.resolve();
      },
      thaw: () => {
        freezes.push('thaw');

        return Promise.resolve();
      },
    },
  };

  return Object.assign(host, {
    stack,
    github,
    repoDir,
    restic,
    freezes,
    backupLogs,
    deps,
    createScopedApp: async () => {
      const backups = createBackupService({ ...deps, backup: buildMockBackupConfig() });
      const app = github.apps.seed({ clientID: 'Iv1.fakeclient' });

      await host.createTestImage('base');

      writeFileSync(join(host.dataDir, 'images', 'base', 'config.json'), '{}');

      await host.imps.createImp({ name: 'dev' });

      const addApp = (clientId: string, flags: { replace?: true; rebind?: true } = {}) =>
        host.broker.addSecret({
          name: 'app',
          kind: 'github-app',
          value: app.privateKey,
          githubApp: {
            clientId,
            permissions: { contents: 'read', issues: 'write' },
          },
          ...flags,
        });

      await addApp('Iv1.fakeclient');

      await host.broker.addGrant({ kind: 'name', name: 'dev' }, 'app', null, {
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
  await ctx.imps.stopImp({ kind: 'name', name: 'idle' });
  await ctx.imps.createImp({ name: 'napping' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'napping' });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(ctx.freezes).toStrictEqual(['freeze', 'thaw']);
  expect(run.imps).toStrictEqual(['dev', 'idle', 'napping']);
  expect(run.skipped).toStrictEqual([]);

  expect(manifest.imps.map((imp) => [imp.name, imp.state, imp.synced])).toStrictEqual([
    ['dev', 'running', true],
    ['idle', 'stopped', true],
    ['napping', 'sleeping', false],
  ]);
});

test('#runBackup records the time of impd’s clock in its manifest and its last run', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const at = ctx.now();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  const status = await backups.readStatus();

  expect({ createdAt: manifest.createdAt, lastRunAt: status.lastRunAt }).toStrictEqual({
    createdAt: new Date(at),
    lastRunAt: new Date(at),
  });
});

test('#runBackup copies a running imp unsynced when its freeze fails, and logs the freeze', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    freezer: {
      freeze: () => Promise.reject(new Error('the agent did not answer')),
      thaw: () => Promise.resolve(),
    },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const lines = captureImpdLogs();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps.map((imp) => [imp.name, imp.synced])).toStrictEqual([['dev', false]]);

  expect(lines).toContain(
    'WARNING impd.backup imp=dev no freeze, copied unsynced: the agent did not answer',
  );
});

test('#runBackup keeps a synced copy of a running imp whose thaw fails, and logs the thaw', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    freezer: {
      freeze: () => Promise.resolve(),
      thaw: () => Promise.reject(new Error('the agent did not answer')),
    },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const lines = captureImpdLogs();

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps.map((imp) => [imp.name, imp.synced])).toStrictEqual([['dev', true]]);

  expect(lines).toContain(
    'WARNING impd.backup imp=dev thaw failed (the agent thaws on its own): the agent did not answer',
  );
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

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));
  const [recorded] = manifest.imps;

  expect(manifest.version).toBe(1);
  expect(manifestText).not.toContain('"parts":');

  expect(recorded).toMatchObject({
    name: 'dev',
    httpPort: 3000,
    memoryMib: 256,
    imageDigest: 'sha256:base',
  });

  expect(recorded?.checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['one', 'two']);
  expect(manifest.images.map((image) => image.digest)).toStrictEqual(['sha256:base']);
});

test('#runBackup keeps the database copy and the token out of the snapshot', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotId);

  expect(readdirSync(snapshotDir)).toIncludeSameMembers(['images', 'imps', 'manifest.json']);
  expect(readFileSync(join(snapshotDir, 'manifest.json'), 'utf8')).not.toContain('token');
});

test('#restoreBackup restores the disk and checkpoints newest first, with the pin still on the original checkpoint', async () => {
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await runArtifactRetention(ctx);

  const result = await backups.restoreBackup({ name: 'dev' });
  const restored = await readImpByName(ctx.db, 'dev');

  invariant(restored);

  const checkpoints = await listCheckpoints(ctx.db, restored.id);
  const newest = await ctx.storage.openPart(checkpoints[0]?.storageKey ?? '', 'disk');
  const oldest = await ctx.storage.openPart(checkpoints[1]?.storageKey ?? '', 'disk');

  expect(result.imps).toStrictEqual([
    expect.objectContaining({ name: 'dev', state: 'stopped', httpPort: 3000, memoryMib: 256 }),
  ]);

  expect(readFileSync(buildImpPaths(ctx.dataDir, restored.id).disk, 'utf8')).toBe('now');

  expect(checkpoints).toStrictEqual([
    {
      id: expect.not.toBeOneOf(['cp-one', 'cp-two']),
      impId: restored.id,
      label: 'two',
      sizeBytes: expect.toBeNumber(),
      createdAt: new Date('2026-09-02T00:00:00Z'),
      diskBytes: 1003,
      storageKey: expect.toBeString(),
    },
    {
      id: expect.not.toBeOneOf(['cp-one', 'cp-two']),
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
  }).toStrictEqual({ restoredPins: [false, false], keptIDs: ['cp-one'] });
});

test('#restoreBackup keeps the imp’s ID and guest identity when the original is gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await backups.runBackup();
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const restored = await backups.restoreBackup({ all: true });
  const imps = await listImps(ctx.db);

  expect(restored.imps.map((imp) => imp.name)).toIncludeSameMembers(['dev', 'web']);
  expect(restored.wasPublic).toStrictEqual(['shop/web']);
  expect(imps.map((imp) => imp.publicAuth)).toStrictEqual([null, null]);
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

test('#restoreBackup restores an imp from a manifest with no CPU settings with the defaults', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', cpuLimit: 0.5, cpuWeight: 20 });

  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      imps: manifest.imps.map((imp) => {
        const { cpuLimit: _limit, cpuWeight: _weight, isPublic: _public, ...older } = imp;

        return older;
      }),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  const restored = await backups.restoreBackup({ name: 'dev' });
  const imp = await readImpByName(ctx.db, 'dev');

  expect(imp?.cpu).toStrictEqual({ limit: null, weight: 100 });
  expect(restored.wasPublic).toStrictEqual([]);
});

test('#runBackup records the digest an imp cloned from beside the image digest an older impd restores from', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await runSql(ctx.db, 'UPDATE imps SET image_digest = ? WHERE id = ?', ['sha256:older', dev.id]);

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.version).toBe(1);

  expect(manifest.imps[0]).toMatchObject({
    imageDigest: 'sha256:base',
    clonedDigest: 'sha256:older',
  });
});

test('#runBackup records an imp whose image this host holds no copy of by its image’s name and digest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.imps.createImp({
    name: 'dev',
    image: { kind: 'absent', name: 'gone', digest: 'sha256:gone', arch: readHostGuestArch() },
    diskMib: 1,
    prepareDisk: (impId) => ctx.storage.createImpDisk(impId, { kind: 'empty' }),
  });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect({ imp: manifest.imps[0], images: manifest.images }).toMatchObject({
    imp: { name: 'dev', imageDigest: '', absentImageName: 'gone', clonedDigest: 'sha256:gone' },
    images: [],
  });
});

test('#restoreBackup restores an imp whose image this host holds no copy of, with its image’s name and digest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.imps.createImp({
    name: 'dev',
    image: { kind: 'absent', name: 'gone', digest: 'sha256:gone', arch: readHostGuestArch() },
    diskMib: 1,
    prepareDisk: (impId) => ctx.storage.createImpDisk(impId, { kind: 'empty' }),
  });

  await backups.runBackup();
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      imps: manifest.imps.map((imp) => {
        const { clonedDigest: _dropped, ...older } = imp;

        return older;
      }),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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

  await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: original.id },
    source: { kind: 'imp-disk', impId: original.id },
    holder: `imp:${original.id}`,
    tag: { scope: { imp: original.id }, name: 'inherited' },
    meta: { diskBytes: 1024 ** 2, identity: { origin: original.id, wasPending: true } },
  });

  ctx.advance(1000);

  await ctx.client.imps.start({ name: 'orchard' });
  await ctx.client.imps.stop({ name: 'orchard' });

  await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: original.id },
    source: { kind: 'imp-disk', impId: original.id },
    holder: `imp:${original.id}`,
    tag: { scope: { imp: original.id }, name: 'settled' },
    meta: { diskBytes: 1024 ** 2, identity: { origin: original.id, wasPending: false } },
  });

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

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    freezer: {
      freeze: () => {
        freezing.resolve();

        return restarted.promise;
      },
      thaw: () => Promise.resolve(),
    },
  });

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

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps.map((imp) => [imp.name, imp.identityResetPending])).toStrictEqual([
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

  const backups = createBackupService({
    ...ctx.deps,
    db: gate.wrap(ctx.db),
    backup: buildMockBackupConfig(),
  });

  await ctx.createTestImage('web-1111111');

  writeFileSync(join(ctx.dataDir, 'images', 'web-1111111', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev', image: 'web-1111111' });
  await backups.runBackup();
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
  await ctx.images.removeImage('web-1111111');

  await runArtifactRetention(ctx);

  await backups.restoreBackup({ name: 'dev' });

  const row = await ctx.db
    .selectFrom('artifact_tags')
    .innerJoin('artifacts', 'artifacts.id', 'artifact_tags.artifact_id')
    .select('artifacts.last_used_at')
    .where('artifact_tags.scope', '=', 'images')
    .where('artifact_tags.name', '=', 'web-1111111')
    .executeTakeFirstOrThrow();

  expect(row.last_used_at).toBe(ctx.now());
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
    `INFO impd.backup imp=back restored from ${later.snapshotId} (2026-10-02T01:00:00.000Z)`,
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
    data: { kind: 'imp', name: 'dev' },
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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });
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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });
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
  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });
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
    data: { kind: 'imp', name: 'forge/pr-52' },
  });
});

test('#restoreBackup rejects a restore of a project imp whose host label an imp with no project holds, and restores nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const forge = await ctx.imps.createImp({ name: 'web', project: 'forge' });

  await backups.runBackup();
  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });
  await ctx.imps.createImp({ name: 'web--forge' });

  await expect(backups.restoreBackup({ name: forge.id })).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'imp', name: 'forge/web' },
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

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const stored = readFileSync(manifestPath, 'utf8');

  writeFileSync(manifestPath, stored.replaceAll(/"project":\s*null/gv, '"project":"Shop"'));

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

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

  const forgeTarget = { kind: 'resolved', imp: { ...forge, project: 'forge' } } as const;

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant(forgeTarget, 'gh');
  await backups.runBackup();
  await ctx.imps.destroyImp(forgeTarget);

  const namesake = await ctx.imps.createImp({ name: 'pr-52' });

  await backups.restoreBackup({ name: 'forge/pr-52' });

  const restoredGrants = await ctx.broker.listGrants(forgeTarget);

  const namesakeGrants = await ctx.broker.listGrants({
    kind: 'resolved',
    imp: { ...namesake, project: null },
  });

  expect(restoredGrants).toStrictEqual(['gh']);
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
  await ctx.imps.destroyImp({ kind: 'name', name: 'web' });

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
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await fresh.createTestImage('other');

  await seedImageName(fresh, { to: 'base' });

  const restored = await freshBackups.restoreBackup({ all: true });
  const freshDev = await readImpByName(fresh.db, 'dev');

  invariant(freshDev);

  expect(restored.imps.map((imp) => [imp.name, imp.state, imp.image])).toStrictEqual([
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
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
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
      artifacts: fresh.artifacts,
      dataDir: fresh.dataDir,
      backup: buildMockBackupConfig(),
      db: fresh.db,
      openDatabase: openDatabaseFile,
      imps: fresh.imps,
      grants: fresh.broker,
      tokens: fresh.tokens,
      networks: createNetworkService({
        now: Date.now,
        db: fresh.db,
        egress: fresh.egress,
        imps: fresh.imps,
      }),
      storage: fresh.storage,
      images: fresh.images,
      storageGate: fresh.storageGate,
      diskBudget: fresh.diskBudget,
      restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
      now: ctx.now,
      freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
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

test('#restoreBackup rejects a restored image as CONFLICT when its name and its tagged name are both taken', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await fresh.createTestImage('other');

  await seedImageName(fresh, { from: 'other', to: 'base' });

  await fresh.createTestImage('third');

  await seedImageName(fresh, { from: 'third', to: 'base-base' });

  await expect(freshBackups.restoreBackup({ name: 'dev' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message:
      'images base and base-base both exist, or an alias holds one of them; remove one to import this image',
    data: { kind: 'image', name: 'base-base' },
  });
});

test('#runBackup records templates with their source imp and an identity reset still owed', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const templates = createTemplateService({
    findArtifacts: () => ctx.artifacts,
    config: ctx.config,
    db: ctx.db,
    imps: ctx.imps,
    storage: ctx.storage,
    storageGate: ctx.storageGate,
    diskBudget: ctx.diskBudget,
    runImageEviction: ctx.images.runImageEviction,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });
  await templates.createTemplate({ kind: 'name', name: 'dev' }, 'tools');
  await templates.createTemplate({ kind: 'name', name: 'dev' }, 'spare');
  await ctx.imps.createImp({ name: 'copy', image: 'tools', start: false });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.images.map((image) => [image.name, image.source, image.sourceImp])).toStrictEqual(
    [
      ['base', 'oci', null],
      ['spare', 'imp', 'dev'],
      ['tools', 'imp', 'dev'],
    ],
  );

  expect(manifest.imps.map((imp) => [imp.name, imp.identityResetPending])).toStrictEqual([
    ['copy', true],
    ['dev', false],
  ]);
});

test('#restoreBackup restores unused templates with all imps, tagging one whose name is taken', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const templates = createTemplateService({
    findArtifacts: () => ctx.artifacts,
    config: ctx.config,
    db: ctx.db,
    imps: ctx.imps,
    storage: ctx.storage,
    storageGate: ctx.storageGate,
    diskBudget: ctx.diskBudget,
    runImageEviction: ctx.images.runImageEviction,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });
  await templates.createTemplate({ kind: 'name', name: 'dev' }, 'tools');
  await templates.createTemplate({ kind: 'name', name: 'dev' }, 'spare');
  await ctx.imps.createImp({ name: 'copy', image: 'tools', start: false });
  await backups.runBackup();

  const tools = await readImageByName(ctx.db, 'tools');

  invariant(tools);

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await fresh.createTestImage('tools');

  const restored = await freshBackups.restoreBackup({ all: true });
  const spare = await readImageByName(fresh.db, 'spare');
  const copy = await readImpByName(fresh.db, 'copy');

  invariant(copy);

  expect(restored.imps.map((imp) => [imp.name, imp.image])).toStrictEqual([
    ['copy', `tools-${tools.digest.slice(-8)}`],
    ['dev', 'base'],
  ]);

  expect(spare).toMatchObject({ source: 'imp', sourceImp: 'dev' });
  expect(copy.isIdentityResetPending).toBeTrue();
  expect(readFileSync(buildImpPaths(fresh.dataDir, copy.id).disk, 'utf8')).toBe('now');
});

test('#buildBackupsOffError tells the caller to set a repository', () => {
  expect(buildBackupsOffError()).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message:
      'backups are off: set IMP_BACKUP_REPOSITORY (docs/guides/backups.md#set-up-and-check-a-backup)',
  });
});

test('#restoreBackup leaves no imp behind when a restore fails part way', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  rmSync(join(ctx.repoDir, run.snapshotId, manifest.imps[0]?.disk ?? ''));

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow('ENOENT');

  const copy = await readImpByName(ctx.db, 'copy');
  const checkpoints = await listCheckpoints(ctx.db, dev.id);

  expect(ctx.restic.restores).toContain(`imps/${dev.id}/checkpoints/cp-one`);
  expect(copy).toBeUndefined();
  expect(checkpoints.map((checkpoint) => checkpoint.id)).toStrictEqual(['cp-one']);
  expect(readdirSync(join(ctx.dataDir, 'backup', 'restore'))).toStrictEqual([]);
});

test('#restoreBackup logs an imp that a failed restore cannot remove', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  rmSync(join(ctx.repoDir, run.snapshotId, manifest.imps[0]?.disk ?? ''));

  await runSql(
    ctx.db,
    `CREATE TRIGGER keep_copies BEFORE DELETE ON imps WHEN OLD.name = 'copy'
    BEGIN SELECT RAISE(ABORT, 'imp rows kept'); END`,
  );

  const lines = captureImpdLogs();

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow('ENOENT');

  expect(lines).toContainEqual(expect.toInclude('parked: row: imp rows kept'));

  expect(lines).toContain(
    'WARNING impd.backup imp=copy a failed restore left the imp: The removal needs recovery before it can finish.',
  );
});

test('#restoreBackup rejects a restore of a backup that holds no copy of the imp’s image', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(manifestPath, JSON.stringify({ ...manifest, images: [] }));

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow(
    'the backup holds no image sha256:base',
  );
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

  const holding = ctx.imps.withImp({ kind: 'name', name: 'dev' }, () => gate.promise);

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

test('#runBackup leaves out an imp replaced under its name since the database copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'a' });
  await ctx.imps.createImp({ name: 'dev' });
  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const freezing = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig(),
    freezer: {
      freeze: () => {
        freezing.resolve();

        return replaced.promise;
      },
      thaw: () => Promise.resolve(),
    },
  });

  const backup = backups.runBackup();

  const first = await Promise.race([freezing.promise, backup]);

  invariant(first === undefined, 'The backup finished before freezing the running imp');

  try {
    await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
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
  expect(run.skipped).toStrictEqual([{ name: 'dev', reason: 'removed since the database copy' }]);

  expect(ctx.backupLogs).toContain(
    'WARNING impd.backup imp=dev left out: removed since the database copy',
  );
});

test('#runBackup puts no secret, key, password or token of the host in a backup', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  mkdirSync(join(ctx.dataDir, 'tls'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'tls', 'account.json'), 'acme-account-key-text');
  writeFileSync(join(ctx.dataDir, 'restic-password'), 'restic-password-text');
  writeFileSync(join(ctx.dataDir, 'token'), 'api-token-text');

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotId);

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
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps[0]?.grants).toStrictEqual(['gh']);
});

test('#runBackup records a filtered grant apart from the grants of the whole host', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addSecret({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh', null, {
    filter: { methods: ['GET'], paths: ['/repos/**'] },
  });

  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'npm');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps[0]?.grants).toStrictEqual(['npm']);

  expect(manifest.imps[0]?.filteredGrants).toStrictEqual([
    { secret: 'gh', filter: { methods: ['GET'], paths: ['/repos/**'] } },
  ]);
});

test('#restoreBackup restores a filtered grant with its filter', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addSecret({ name: 'npm', kind: 'npm', value: 'npm_value' });

  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh', null, {
    filter: { methods: ['GET'] },
  });

  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'npm');
  await backups.runBackup();
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const grants = await ctx.broker.listGrantDetails({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([
    { secret: 'gh', filter: { methods: ['GET'] }, scope: null },
    { secret: 'npm', filter: null, scope: null },
  ]);
});

test('#runBackup records a scoped grant in scopedGrants only, with its secret’s binding', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const [imp] = BackupManifestSchema.parse(JSON.parse(manifestText)).imps;

  expect(imp?.grants).toStrictEqual([]);
  expect(imp?.filteredGrants).toStrictEqual([]);

  expect(imp?.scopedGrants).toStrictEqual([
    {
      secret: 'app',
      filter: { methods: ['GET'] },
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      clientId: 'Iv1.fakeclient',
      permissions: { contents: 'read', issues: 'write' },
      repoPins: null,
    },
  ]);
});

test('#runBackup leaves a github-app grant with no scope out of every grant list', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const dev = await readImpByName(ctx.db, 'dev');
  const app = await readSecret(ctx.db, 'app');

  invariant(dev);
  invariant(app);

  // the state the upgrade to owner-named scopes leaves: a github-app grant with no scope
  await writeGrant(ctx.db, dev.id, app, { filter: undefined, scope: null });

  const run = await scoped.backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const [imp] = BackupManifestSchema.parse(JSON.parse(manifestText)).imps;

  expect([imp?.grants, imp?.filteredGrants, imp?.scopedGrants]).toStrictEqual([[], [], []]);
});

test('#restoreBackup restores a scoped grant with its scope and filter', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await scoped.backups.runBackup();

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrantDetails({ kind: 'name', name: 'back' });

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
  const dev = await readImpByName(ctx.db, 'dev');
  const app = await readSecret(ctx.db, 'app');

  invariant(dev);
  invariant(app);

  await removeCheckedGrant(ctx.db, dev.id, 'app', { authority: null });

  await writeGrant(ctx.db, dev.id, app, {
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
  const grants = await ctx.broker.listGrants({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('client ID') },
  ]);
});

test('#restoreBackup skips a scoped grant, and says so, when its scope holds a field it does not know', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));

  writeFileSync(
    manifestPath,
    JSON.stringify(manifest).replace(
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"]}',
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"],"paths":["src/**"]}',
    ),
  );

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrants({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('does not know') },
  ]);
});

test('#restoreBackup skips a scoped grant when the secret has another permission set', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await scoped.backups.runBackup();

  await ctx.broker.addSecret({
    name: 'app',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: {
      clientId: 'Iv1.fakeclient',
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

  await ctx.broker.removeGrant({ kind: 'name', name: 'dev' }, 'app');
  await ctx.broker.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'deploy');
  await scoped.backups.runBackup();
  await ctx.broker.removeGrant({ kind: 'name', name: 'dev' }, 'deploy');
  await ctx.broker.deleteSecret('deploy');

  await ctx.broker.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrants({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'deploy', reason: expect.toInclude('needs a scope') },
  ]);
});

test('#restoreBackup skips, and says so, a grant from a manifest before scopes when its secret is a github-app secret', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();

  await ctx.broker.removeGrant({ kind: 'name', name: 'dev' }, 'app');
  await ctx.broker.addSecret({ name: 'deploy', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'deploy');

  const run = await scoped.backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      imps: manifest.imps.map((imp) => {
        const { grantsScoped: _dropped, scopedGrants: _alsoDropped, ...older } = imp;

        return older;
      }),
    }),
  );

  await ctx.broker.removeGrant({ kind: 'name', name: 'dev' }, 'deploy');
  await ctx.broker.deleteSecret('deploy');

  await ctx.broker.addSecret({
    name: 'deploy',
    kind: 'github-app',
    value: scoped.app.privateKey,
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrantDetails({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'deploy', reason: expect.toInclude('needs a scope') },
  ]);
});

test('#restoreBackup skips, and says so, a scoped grant from a manifest whose scope names no owner', async () => {
  const ctx = await setupTest();
  const scoped = await ctx.createScopedApp();
  const run = await scoped.backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));

  writeFileSync(
    manifestPath,
    JSON.stringify(manifest).replace(
      '"scope":{"kind":"github-app","owner":"octo-org","repositories":["widgets"]}',
      '"scope":{"kind":"github-app","repositories":["widgets"]}',
    ),
  );

  const result = await scoped.backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrants({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual([]);

  expect(result.skippedGrants).toStrictEqual([
    { imp: 'back', secret: 'app', reason: expect.toInclude('names no owner') },
  ]);
});

test('#restoreBackup regrants a restored imp by name and skips a secret that is gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addSecret({ name: 'npm-old', kind: 'npm', value: 'npm_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'npm-old');
  await backups.runBackup();
  await ctx.broker.deleteSecret('npm-old');

  const result = await backups.restoreBackup({ name: 'dev', as: 'back' });
  const grants = await ctx.broker.listGrants({ kind: 'name', name: 'back' });

  expect(grants).toStrictEqual(['gh']);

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

  await ctx.egress.setPolicy(
    { kind: 'name', name: 'dev' },
    { mode: 'box', allow: ['github.com', '*.npmjs.org'] },
  );

  await backups.runBackup();
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const policy = await ctx.egress.readPolicy({ kind: 'name', name: 'back' });

  expect(policy).toStrictEqual({ mode: 'box', allow: ['github.com', '*.npmjs.org'] });
});

test('#runBackup records the networks an imp is on in the manifest', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const networks = createNetworkService({
    now: Date.now,
    db: ctx.db,
    egress: ctx.egress,
    imps: ctx.imps,
  });

  await networks.createNetwork('lab');
  await networks.joinNetwork('lab', { kind: 'name', name: 'dev' }, () => true);

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps[0]?.networks).toStrictEqual(['lab']);
});

test('#restoreBackup puts a restored imp back on its networks, made again when gone', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const networks = createNetworkService({
    now: Date.now,
    db: ctx.db,
    egress: ctx.egress,
    imps: ctx.imps,
  });

  await networks.createNetwork('lab');
  await networks.joinNetwork('lab', { kind: 'name', name: 'dev' }, () => true);
  await backups.runBackup();
  await networks.removeNetwork('lab');
  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const restored = await networks.listNetworks(() => true);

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

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      imps: [{ ...manifest.imps[0], egressPolicy: 'granted-only' }],
    }),
  );

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const policy = await ctx.egress.readPolicy({ kind: 'name', name: 'back' });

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

  const before = ctx.restic.restores.length;

  await backups.restoreBackup({ name: 'dev', as: 'copy' });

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

  const failed = await backups.runScheduled().catch((error: unknown) => error);

  ctx.restic.state.failBackup = false;

  ctx.advance(60 * 1000);

  await backups.runBackup();

  const before = ctx.restic.calls.length;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  expect(failed).toBeInstanceOf(Error);
  expect(ctx.restic.calls.slice(before)).toStrictEqual([]);
});

test('#runScheduled waits twice as long after each failed scheduled run, up to the interval', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  const ticks: boolean[] = [];

  ctx.restic.state.failBackup = true;

  for (const minutes of [0, 4, 1, 9, 1, 20, 40, 59, 1]) {
    ctx.advance(minutes * 60 * 1000);

    const before = ctx.restic.calls.length;

    await backups.runScheduled().catch(() => {});

    ticks.push(ctx.restic.calls.length > before);
  }

  expect(ticks).toStrictEqual([true, false, true, false, true, true, true, false, true]);
});

test('#runScheduled waits the whole interval again after a scheduled run that succeeds past a failure', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ intervalS: 3600 }),
  });

  ctx.restic.state.failBackup = true;

  await backups.runScheduled().catch(() => {});

  ctx.restic.state.failBackup = false;

  ctx.advance(5 * 60 * 1000);

  await backups.runScheduled();

  const ticks: boolean[] = [];

  for (const minutes of [5, 25, 30]) {
    ctx.advance(minutes * 60 * 1000);

    const before = ctx.restic.calls.length;

    await backups.runScheduled();

    ticks.push(ctx.restic.calls.length > before);
  }

  expect(ticks).toStrictEqual([false, false, true]);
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

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  expect(manifest.imps[0]?.usedBytes).toBeWithin(1, 1024 ** 2);
  expect(manifest.imps[0]?.checkpoints[0]?.usedBytes).toBeWithin(1, 1024 ** 2);
});

test('#restoreBackup holds the storage gate for a restored image and disk room for each restored file', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const dev = await ctx.imps.createImp({ name: 'dev' });

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'one');

  await seedLegacyCheckpoint(ctx, buildMockNewCheckpoint({ id: 'cp-one', impId: dev.id }));

  writeFileSync(buildImpPaths(ctx.dataDir, dev.id).disk, 'now');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));
  const [recorded] = manifest.imps;

  invariant(recorded);

  const [checkpoint] = recorded.checkpoints;

  invariant(checkpoint);

  const usedBytes = recorded.usedBytes ?? -1;
  const checkpointUsedBytes = checkpoint.usedBytes ?? -1;

  const fresh = await startTestImpd(ctx.stack);

  const freshRestic = buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) });

  const freshBackups = createBackupService({
    runCommand,
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: freshRestic.restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  const seen: { directory: string; isJoined: boolean; pendingBytes: number }[] = [];

  freshRestic.state.onRestore = async (directory) => {
    const status = await fresh.diskBudget.readStatus();

    seen.push({
      directory,
      isJoined: fresh.storageGate.countInFlight() > 0,
      pendingBytes: status.pendingBytes,
    });
  };

  await freshBackups.restoreBackup({ name: 'dev' });

  expect(seen).toStrictEqual([
    {
      directory: 'images/base',
      isJoined: true,
      pendingBytes: expect.toSatisfy((bytes: number) => bytes > 0),
    },

    { directory: dirname(checkpoint.disk), isJoined: true, pendingBytes: 2 * checkpointUsedBytes },
    { directory: dirname(recorded.disk), isJoined: true, pendingBytes: 2 * usedBytes },
  ]);
});

test('#restoreBackup grants a restored imp against the secret as it is now', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');
  await backups.runBackup();

  await ctx.broker.addSecret({
    name: 'gh',
    kind: 'custom',
    value: 'ghp_other',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  const back = await readImpByName(ctx.db, 'back');
  const secret = await readSecret(ctx.db, 'gh');

  invariant(back);
  invariant(secret);

  const rows = await ctx.db.selectFrom('grants').selectAll().execute();
  const isGranted = await ctx.broker.isGranted(back.id, 'api.github.com');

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
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const made = await ctx.tokens.create(
    {
      name: 'agent',
      scope: 'manage',
      imps: ['back*'],
      grantable: ['gh'],
    },
    buildMockPrincipal(),
  );

  const caller = ctx.tokens.authenticate(made.secret);

  invariant(caller);

  const tokenId = caller.credentialId;
  const [entry] = caller.grantable;
  const generation = entry?.generation;

  invariant(generation !== undefined);

  await backups.runBackup();

  await ctx.broker.addSecret({
    name: 'gh',
    kind: 'custom',
    value: 'ghp_other',
    rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
    replace: true,
    rebind: true,
  });

  await backups.restoreBackup({ name: 'dev', as: 'back' });

  await expect(
    ctx.broker.removeGrant({ kind: 'name', name: 'back' }, 'gh', { tokenId, generation }),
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

  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));

  const checkpointsBefore = await ctx.db.selectFrom('checkpoints').selectAll().execute();

  const impsBefore = await ctx.db
    .selectFrom('imps')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();

  const secretsBefore = await ctx.db.selectFrom('secrets').selectAll().execute();
  const grantsBefore = await ctx.db.selectFrom('grants').selectAll().execute();

  rmSync(join(ctx.repoDir, run.snapshotId, manifest.imps[0]?.disk ?? ''));

  await expect(backups.restoreBackup({ name: 'dev', as: 'copy' })).rejects.toThrow('ENOENT');

  const impsAfter = await ctx.db
    .selectFrom('imps')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();

  const secretsAfter = await ctx.db.selectFrom('secrets').selectAll().execute();
  const grantsAfter = await ctx.db.selectFrom('grants').selectAll().execute();
  const checkpointsAfter = await ctx.db.selectFrom('checkpoints').selectAll().execute();

  expect(ctx.restic.restores).toContain(`imps/${dev.id}/checkpoints/cp-one`);
  expect(impsAfter).toStrictEqual(impsBefore);
  expect(secretsAfter).toStrictEqual(secretsBefore);
  expect(grantsAfter).toStrictEqual(grantsBefore);
  expect(checkpointsAfter).toStrictEqual(checkpointsBefore);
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

  const snapshotDir = join(ctx.repoDir, run.snapshotId);

  const files = readdirSync(snapshotDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(snapshotDir.length));

  const texts = files.map((file) => readFileSync(join(snapshotDir, file), 'latin1')).join('\n');

  expect(files).toContain(`/${BACKUP_TREE.buildDisk(dev.id)}`);
  expect(files).not.toSatisfyAny((file: string) => file.includes(chat.id));
  expect(texts).not.toInclude('transcript-in-plain-text');
});

test('#runBackup names an imp created with backup off in the run, the tags and the manifest, with why', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const chat = await ctx.imps.createImp({ name: 'chat', isBackedUp: false });
  const run = await backups.runBackup();

  const manifestText = readFileSync(join(ctx.repoDir, run.snapshotId, 'manifest.json'), 'utf8');
  const manifest = BackupManifestSchema.parse(JSON.parse(manifestText));
  const [snapshot] = ctx.restic.readSnapshots();

  expect(run.imps).toStrictEqual(['dev']);
  expect(run.skipped).toStrictEqual([]);
  expect(run.excluded).toStrictEqual([{ name: 'chat', reason: 'created with backup off' }]);
  expect(manifest.imps.map((imp) => imp.name)).toStrictEqual(['dev']);

  expect(manifest.excluded).toStrictEqual([
    { id: chat.id, project: null, name: 'chat', reason: 'created with backup off' },
  ]);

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

  await ctx.imps.destroyImp({ kind: 'name', name: 'chat' });

  await expect(backups.restoreBackup({ name: 'chat' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `imp chat is left out of backups (created with backup off): backup ${run.snapshotId} (2026-10-02T00:00:00.000Z) holds none of its files`,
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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...older, project: 'forge' } });

  const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });

  await backups.runBackup();
  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...newer, project: 'forge' } });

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

  await ctx.imps.destroyImp({ kind: 'name', name: 'web' });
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

    await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...older, project: 'forge' } });

    const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });
    const run = await backups.runBackup();

    const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
    const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

    writeFileSync(
      manifestPath,
      JSON.stringify({
        ...manifest,
        excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
      }),
    );

    await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...newer, project: 'forge' } });

    await expect(backups.restoreBackup({ name: reference })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `backup ${run.snapshotId} (2026-10-02T01:00:00.000Z) leaves out an imp named web (created with backup off) without recording its project, so it may be ${reference}; restore it --at a time before that backup`,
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

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...studio, project: 'studio' } });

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

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...plain, project: null } });

  await expect(backups.restoreBackup({ name: 'cache' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `backup ${run.snapshotId} (2026-10-02T00:00:00.000Z) leaves out an imp named cache (created with backup off) without recording its project, so it may be cache; restore it --at a time before that backup`,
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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });
  await ctx.imps.createImp({ name: 'web', isBackedUp: false });

  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }),
  );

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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...forge, project: 'forge' } });

  const plain = await ctx.imps.createImp({ name: 'web', isBackedUp: false });
  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...plain, project: null } });

  await expect(backups.restoreBackup({ name: 'web' })).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: `imp web is left out of backups (created with backup off): backup ${run.snapshotId} (2026-10-02T01:00:00.000Z) holds none of its files`,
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

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...older, project: 'forge' } });

  const newer = await ctx.imps.createImp({ name: 'web', project: 'forge', isBackedUp: false });
  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      excluded: manifest.excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
    }),
  );

  await ctx.imps.destroyImp({ kind: 'resolved', imp: { ...newer, project: 'forge' } });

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
  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });
  await ctx.imps.destroyImp({ kind: 'name', name: 'chat' });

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
  await ctx.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev'] }, buildMockPrincipal());

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotId);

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
    file: 'database/impd.sqlite',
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
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_never_backed_up' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const made = await ctx.tokens.create(
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  mkdirSync(join(ctx.dataDir, 'tls'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'tls', 'account.json'), 'acme-account-key-text');
  writeFileSync(join(ctx.dataDir, 'restic-password'), 'restic-password-text');
  writeFileSync(join(ctx.dataDir, 'token'), 'api-token-text');

  const run = await backups.runBackup();

  const snapshotDir = join(ctx.repoDir, run.snapshotId);

  const files = readdirSync(snapshotDir, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );

  const texts = files
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
    .join('\n');

  const [, tokenSecret = ''] = made.secret.split('.');

  expect(files.map((entry) => join(entry.parentPath, entry.name))).not.toSatisfyAny(
    (path: string) => /secrets|broker|tls|password|token/v.test(path.slice(snapshotDir.length)),
  );

  expect(texts).not.toMatch(
    /ghp_never_backed_up|acme-account-key-text|restic-password-text|api-token-text|PRIVATE KEY/v,
  );

  expect(texts).not.toInclude(tokenSecret);
});

test('#runBackup holds the database copy’s size from the disk budget while it writes the copy', async () => {
  const ctx = await setupTest();

  const held: number[] = [];

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
    diskBudget: {
      requireRoom: (bytes) => ctx.diskBudget.requireRoom(bytes),
      withRoom: (bytes, task) => {
        held.push(bytes);

        return ctx.diskBudget.withRoom(bytes, task);
      },
    },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const copyBytes = statSync(join(ctx.repoDir, run.snapshotId, 'database', 'impd.sqlite')).size;

  expect(held).toStrictEqual([copyBytes]);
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

  const snapshotDir = join(ctx.repoDir, run.snapshotId);
  const manifestText = readFileSync(join(snapshotDir, 'manifest.json'), 'utf8');

  expect(readdirSync(snapshotDir)).toIncludeSameMembers(['images', 'imps', 'manifest.json']);
  expect(BackupManifestSchema.parse(JSON.parse(manifestText)).database).toBeNull();
});

test('#restoreBackup brings back the named tokens, the secrets and the grants on a fresh host from the database copy', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const made = await ctx.tokens.create(
    { name: 'agent', scope: 'exec', imps: ['dev'] },
    buildMockPrincipal(),
  );

  const run = await backups.runBackup();
  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  const lines = captureImpdLogs();

  const restored = await freshBackups.restoreBackup({ all: true });
  const grants = await fresh.broker.listGrants({ kind: 'name', name: 'dev' });

  expect(restored.database).toStrictEqual({ tokens: ['agent'], secrets: ['gh'], skipped: [] });
  expect(restored.skippedGrants).toStrictEqual([]);

  expect(fresh.tokens.authenticate(made.secret)).toMatchObject({
    display: 'agent',
    grants: [{ scope: 'exec', on: { names: ['dev'] } }],
  });

  expect(grants).toStrictEqual(['gh']);

  expect(lines).toContain(
    `INFO impd.backup restored 1 tokens and 1 secrets from ${run.snapshotId}`,
  );
});

test('#restoreBackup holds the database copy’s size from the disk budget while it restores the copy', async () => {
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
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: freshRestic.restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  const seen: { directory: string; pendingBytes: number }[] = [];

  freshRestic.state.onRestore = async (directory) => {
    const status = await fresh.diskBudget.readStatus();

    seen.push({ directory, pendingBytes: status.pendingBytes });
  };

  await freshBackups.restoreBackup({ all: true });

  const copyBytes = statSync(join(ctx.repoDir, run.snapshotId, 'database', 'impd.sqlite')).size;

  expect(seen).toPartiallyContain({ directory: 'database', pendingBytes: copyBytes });
});

test('#restoreBackup refuses a backup whose manifest names its database copy at another path', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({
    ...ctx.deps,
    backup: buildMockBackupConfig({ database: true }),
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });

  const run = await backups.runBackup();

  const manifestPath = join(ctx.repoDir, run.snapshotId, 'manifest.json');
  const manifest = BackupManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));

  writeFileSync(
    manifestPath,
    JSON.stringify({ ...manifest, database: { file: '../../x/impd.sqlite', sizeBytes: 1 } }),
  );

  await ctx.imps.destroyImp({ kind: 'name', name: 'dev' });

  await expect(backups.restoreBackup({ all: true })).rejects.toThrow(
    'the backup names its database copy at ../../x/impd.sqlite, not database/impd.sqlite',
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
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });

  const made = await ctx.tokens.create(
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
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await freshBackups.restoreBackup({ all: true });

  const caller = fresh.tokens.authenticate(made.secret);

  invariant(caller);

  const tokenId = caller.credentialId;
  const [entry] = caller.grantable;
  const generation = entry?.generation;

  invariant(generation !== undefined);

  await fresh.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh', { tokenId, generation });

  const grants = await fresh.broker.listGrants({ kind: 'name', name: 'dev' });

  expect(grants).toStrictEqual(['gh']);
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
  await ctx.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_value' });
  await ctx.tokens.create({ name: 'agent', scope: 'exec', imps: ['dev'] }, buildMockPrincipal());
  await backups.runBackup();

  const fresh = await startTestImpd(ctx.stack);

  const freshBackups = createBackupService({
    runCommand,
    artifacts: fresh.artifacts,
    dataDir: fresh.dataDir,
    backup: buildMockBackupConfig(),
    db: fresh.db,
    openDatabase: openDatabaseFile,
    imps: fresh.imps,
    grants: fresh.broker,
    tokens: fresh.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: fresh.db,
      egress: fresh.egress,
      imps: fresh.imps,
    }),
    storage: fresh.storage,
    images: fresh.images,
    storageGate: fresh.storageGate,
    diskBudget: fresh.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  const restored = await freshBackups.restoreBackup({ name: 'dev' });
  const secrets = await fresh.broker.listSecrets(() => true);

  expect(restored.database).toBeUndefined();
  expect(fresh.tokens.list()).toStrictEqual([]);
  expect(secrets).toStrictEqual([]);
});

test('#restoreBackup tells two imps with one id on two hosts apart by issuer, and refuses a session record without one', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const hostB = await startTestImpd(ctx.stack, {
    frozenClockMs: Date.UTC(2026, 9, 2),
    env: { IMP_IDENTITY_ISSUER: 'imp-host-b' },
  });

  const backupsB = createBackupService({
    runCommand,
    artifacts: hostB.artifacts,
    dataDir: hostB.dataDir,
    backup: buildMockBackupConfig(),
    db: hostB.db,
    openDatabase: openDatabaseFile,
    imps: hostB.imps,
    grants: hostB.broker,
    tokens: hostB.tokens,
    networks: createNetworkService({
      now: Date.now,
      db: hostB.db,
      egress: hostB.egress,
      imps: hostB.imps,
    }),
    storage: hostB.storage,
    images: hostB.images,
    storageGate: hostB.storageGate,
    diskBudget: hostB.diskBudget,
    restic: buildStubRestic({ repoDir: ctx.repoDir, now: () => new Date(ctx.now()) }).restic,
    now: ctx.now,
    freezer: { freeze: () => Promise.resolve(), thaw: () => Promise.resolve() },
  });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  const rule = {
    host: 'tasks.imp.internal',
    header: 'authorization',
    scheme: 'bearer',
    identity: true,
  } as const;

  await ctx.client.secrets.add({ name: 'tasks', kind: 'static', value: 'v1', rules: [rule] });
  await hostB.client.secrets.add({ name: 'tasks', kind: 'static', value: 'v1', rules: [rule] });

  const onA = await ctx.imps.createImp({ name: 'dev' });

  await ctx.client.grants.add({ name: 'dev', secret: 'tasks' });

  // the imp keeps running on host A while its backup restores on host B
  await backups.runBackup();
  await backupsB.restoreBackup({ all: true });

  const onB = await readImpByName(hostB.db, 'dev');

  invariant(onB);

  // the same key files that each host's broker signs with
  const identityA = loadOrCreateIdentity({
    directory: join(ctx.dataDir, 'broker', 'identity'),
    issuer: 'imp-host-a',
    now: ctx.now,
  });

  const identityB = loadOrCreateIdentity({
    directory: join(hostB.dataDir, 'broker', 'identity'),
    issuer: 'imp-host-b',
    now: hostB.now,
  });

  const audience = 'tasks.imp.internal';
  const nowSeconds = Math.floor(ctx.now() / 1000);

  const documentA = await ctx.client.identity.jwks();
  const documentB = await hostB.client.identity.jwks();

  const options = { issuers: [documentA, documentB], audience, nowSeconds };

  const callerA = await verifyImpIdentity(identityA.mintToken(onA, audience), options);
  const callerB = await verifyImpIdentity(identityB.mintToken(onB, audience), options);
  const grantsOnB = await hostB.client.grants.listNames({ name: 'dev' });

  const record = { impID: onA.id, impIssuer: 'imp-host-a', impName: 'dev' };

  expect(onB.id).toBe(onA.id);
  expect(grantsOnB).toStrictEqual(['tasks']);

  expect([
    checkSessionImp(callerA, record),
    checkSessionImp(callerB, record),
    checkSessionImp(callerA, { ...record, impIssuer: null }),
  ]).toStrictEqual([
    { kind: 'allowed' },
    { kind: 'refused', reason: 'other-host' },
    { kind: 'refused', reason: 'imp-issuer-unknown' },
  ]);
});

test('#runBackup keeps the identity key and the host key out of a snapshot, a staged key as well', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');

  writeFileSync(join(ctx.dataDir, 'images', 'base', 'config.json'), '{}');

  await ctx.imps.createImp({ name: 'dev' });
  await ctx.client.identity.stageKey({ at: new Date(Date.now() + 3_600_000) });

  const run = await backups.runBackup();

  const files = readdirSync(join(ctx.repoDir, run.snapshotId), {
    recursive: true,
    encoding: 'utf8',
  });

  expect(files.filter((file) => /\.pem$|identity/u.test(file))).toStrictEqual([]);
});

test('#runBackup refuses a caller whose guard fails once it holds the backup lock, and freezes nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  await ctx.createTestImage('base');
  await ctx.imps.createImp({ name: 'dev' });

  const refused = backups.runBackup(() => Promise.reject(buildCredentialGoneError()));

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect([ctx.freezes, readdirSync(ctx.repoDir)]).toStrictEqual([[], []]);
});

test('#restoreBackup refuses a caller whose guard fails once it holds the backup lock, and restores nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });

  const refused = backups.restoreBackup({ all: true }, () =>
    Promise.reject(buildCredentialGoneError()),
  );

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const imps = await listImps(ctx.db);

  expect(imps).toStrictEqual([]);
});

test('#checkBackups refuses a caller whose guard fails once it holds the backup lock, and checks nothing', async () => {
  const ctx = await setupTest();

  const backups = createBackupService({ ...ctx.deps, backup: buildMockBackupConfig() });
  const refused = backups.checkBackups(undefined, () => Promise.reject(buildCredentialGoneError()));

  await expect(refused).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  expect(ctx.restic.calls).toStrictEqual([]);
});
