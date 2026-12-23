import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BackupRestore, BackupRun, BackupStatus, ImpState } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { TokenStore } from '../../identity/auth/token-store';
import type { ImageService } from '../../imps/images/image-service';
import { FREEZE_TIMEOUT_MS } from '../../imps/imps/create-consistent-disk';
import type { DiskFreezer } from '../../imps/imps/create-consistent-disk';
import type { LockedImp } from '../../imps/imps/imp-lock';
import type { Imps } from '../../imps/imps/imp-service';
import type { NetworkService } from '../../network/networks/network-service';
import type { ImpDatabase, OpenImpDatabase } from '../../platform/db/open-database';
import { parseStoredPolicy } from '../../platform/db/read-egress-policy';
import type { LiveGuard } from '../../platform/db/types';
import { removePartialCopy } from '../../platform/db/write-database-copy';
import { NOT_BACKED_UP_REASON } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildBackoffMs } from '../../platform/process/build-backoff-ms';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { buildKeyedMutex } from '../../platform/process/keyed-mutex';
import { sendFreeze, sendThaw } from '../../vm/agent-client/send-agent-request';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import { BACKUP_TREE, buildBackupPaths } from '../../vm/storage/build-imp-paths';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { BackupTree, StorageBackend } from '../../vm/storage/storage-backend';
import type { StorageGate } from '../../vm/storage/storage-gate';
import type { ImpGrants } from '../imp-grants';
import { collectGrantLists } from '../imp-import/collect-grant-lists';
import type { BackupConfig } from './backup-config';
import type { BackupManifest } from './backup-manifest';
import { createBackupState } from './create-backup-state';
import { readDatabaseCopy } from './read-database-copy';
import type { DatabaseCopy } from './read-database-copy';
import { removeCutOffRestore } from './remove-cut-off-restore';
import { createRestic, isResticLocked } from './restic';
import type { Restic } from './restic';
import { runRestore } from './run-restore';
import type { RestoreInput } from './run-restore';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATABASE_COPY_FILE = 'db.sqlite';

// A prune holds restic's exclusive lock, so it runs once a day; a check reads
// packs back from the bucket, so it runs once a week and a part at a time.
const PRUNE_EVERY_MS = DAY_MS;
const CHECK_EVERY_MS = 7 * DAY_MS;
const CHECK_SUBSET = '5%';

// Six ticks of 5 minutes outlast restic's 30 minutes, after which a lock left
// behind is stale and unlock removes it.
const PRUNE_LOCK_TRIES = 6;
const RETRY_FIRST_MS = 5 * 60 * 1000;
const BUSY_REASON = 'busy with another job';

interface DiskCopy {
  readonly state: ImpState;
  readonly synced: boolean;
}

export interface BackupService {
  // `guard` runs once the backup mutex is held and the storage gate admits the backup, before its
  // first repository work
  readonly runBackup: (guard?: LiveGuard) => Promise<BackupRun>;
  readonly readStatus: () => Promise<BackupStatus>;
  readonly restoreBackup: (input: RestoreInput, guard?: LiveGuard) => Promise<BackupRestore>;
  readonly checkBackups: (subset?: string, guard?: LiveGuard) => Promise<void>;

  // Removes what a restore left when impd stopped: its downloaded files, and the imp it was
  // creating. Run it at impd's start, before anyone can start that imp on its partial disk.
  readonly removeCutOffRestore: () => Promise<void>;
  readonly runScheduled: () => Promise<void>;
}

export interface BackupServiceDeps {
  readonly dataDir: string;
  readonly backup: BackupConfig;
  readonly db: ImpDatabase;
  readonly openDatabase: OpenImpDatabase;
  readonly imps: Pick<
    Imps,
    'createImp' | 'destroyImp' | 'destroyImpId' | 'tryLockImpId' | 'requireFreeName' | 'dialImp'
  >;
  readonly grants: Pick<ImpGrants, 'addGrant'>;
  readonly tokens: Pick<TokenStore, 'createRestored'>;
  readonly networks: Pick<NetworkService, 'writeMissingNetworks' | 'removeEmptyNetworks'>;
  readonly storage: StorageBackend;
  readonly artifacts: Pick<ArtifactService, 'createArtifact' | 'holdArtifact'>;
  readonly images: Pick<ImageService, 'resolveImage'>;
  readonly restic?: Restic;
  readonly runCommand: CommandRunner;
  readonly freezer?: DiskFreezer;
  readonly now: () => number;
  readonly storageGate: StorageGate;
  readonly diskBudget: Pick<DiskBudget, 'requireRoom' | 'withRoom'>;
}

export function buildBackupsOffError(): ImpdError<'PRECONDITION_FAILED'> {
  return new ImpdError('PRECONDITION_FAILED', {
    message:
      'backups are off: set IMP_BACKUP_REPOSITORY (docs/guides/backups.md#set-up-and-check-a-backup)',
  });
}

interface ReadManifestOptions {
  readonly runId: string;
  readonly copy: DatabaseCopy;
  readonly copies: ReadonlyMap<string, DiskCopy>;
  readonly tree: BackupTree;
  readonly excluded: BackupManifest['excluded'];
  readonly database: BackupManifest['database'];
}

export function createBackupService(deps: BackupServiceDeps): BackupService {
  const now = deps.now;
  const readDate = () => new Date(now());
  const freezer = deps.freezer ?? { freeze: sendFreeze, thaw: sendThaw };
  const storage = deps.storage;
  const paths = buildBackupPaths(deps.dataDir);

  // a run that a crash cut short can leave the copy it was scrubbing
  removePartialCopy(join(paths.directoryPath, DATABASE_COPY_FILE));

  const restic =
    deps.restic ??
    createRestic({ config: deps.backup, cacheDir: paths.cache, runCommand: deps.runCommand });

  const stateFile = createBackupState(paths);
  const readState = stateFile.readState;
  const writeState = stateFile.writeState;
  const storageGate = deps.storageGate;
  const diskBudget = deps.diskBudget;
  const mutex = buildKeyedMutex();
  const runExclusive = <T>(task: () => Promise<T>) => mutex.runExclusive('backup', task);
  const retry = { failures: 0, lastFailureAt: 0, pruneLocks: 0 };

  const probeRunDue = (): boolean => {
    const at = now();
    const intervalMs = deps.backup.intervalS * 1000;

    if (retry.failures > 0) {
      const waitMs = buildBackoffMs(retry.failures, { baseMs: RETRY_FIRST_MS, capMs: intervalMs });

      return at - retry.lastFailureAt >= waitMs;
    }

    return at - (readState().lastRunAt?.getTime() ?? 0) >= intervalMs;
  };

  const restoreDeps = {
    ...deps,
    restic,
    paths,
    now: readDate,
    progress: {
      readOpenPoint: () => readState().openRestoreID,
      writeOpenPoint: (openRestoreID: string | null) => {
        writeState({ openRestoreID });
      },
      writeRestoringImp: (restoringImpID: string) => {
        writeState({ restoringImpID });
      },
    },
  };

  const createCopy = async (imp: LockedImp, runId: string): Promise<DiskCopy> => {
    if (imp.state !== 'running') {
      await storage.createBackupCopy(imp.id, runId, { isReusable: true });

      return { state: imp.state, synced: imp.state === 'stopped' };
    }

    const dial = deps.imps.dialImp(imp);

    try {
      await freezer.freeze(dial, FREEZE_TIMEOUT_MS);
    } catch (error) {
      getImpdLogger('backup')
        .with({ imp: imp.name })
        .warning('no freeze, copied unsynced: {error}', { error: getErrorMessage(error) });

      await storage.createBackupCopy(imp.id, runId, { isReusable: false });

      return { state: imp.state, synced: false };
    }

    try {
      await storage.createBackupCopy(imp.id, runId, { isReusable: false });
    } finally {
      await freezer.thaw(dial).catch((error: unknown) => {
        getImpdLogger('backup')
          .with({ imp: imp.name })
          .warning('thaw failed (the agent thaws on its own): {error}', {
            error: getErrorMessage(error),
          });
      });
    }

    return { state: imp.state, synced: true };
  };

  // restic restores a sparse disk sparse again, so its blocks measure the room
  // a restore needs.
  const readTreeUsedBytes = (file: string): number => statSync(join(paths.tree, file)).blocks * 512;

  const readManifest = (options: ReadManifestOptions): BackupManifest => {
    const copy = options.copy;
    const copies = options.copies;
    const tree = options.tree;

    const digests = new Map(copy.images.map((image) => [image.id, image.digest]));
    const githubAppSecrets = new Set(copy.apps.map((app) => app.name));

    const grantLists = new Map(
      copy.imps.map((imp) => [
        imp.id,
        collectGrantLists(
          copy.grants.flatMap((grant) =>
            grant.impId === imp.id
              ? [{ secret: grant.secretName, filter: grant.filter, scope: grant.scope }]
              : [],
          ),
          githubAppSecrets,
        ),
      ]),
    );

    return {
      version: 1,
      runId: options.runId,
      createdAt: readDate(),
      imps: copy.imps
        .filter((imp) => tree.impIds.has(imp.id))
        .map((imp) => ({
          id: imp.id,
          name: imp.name,
          imageDigest: imp.imageId === null ? '' : (digests.get(imp.imageId) ?? ''),
          clonedDigest: imp.imageDigest,
          absentImageName: imp.imageId === null ? (imp.imageName ?? '') : undefined,
          vcpus: imp.vcpus,
          memoryMib: imp.memoryMib,
          maxMemoryMib: imp.maxMemoryMib,
          httpPort: imp.httpPort,
          state: copies.get(imp.id)?.state ?? imp.state,
          synced: copies.get(imp.id)?.synced ?? false,
          dir: BACKUP_TREE.buildImpDir(imp.id),
          egressPolicy: parseStoredPolicy(imp.egressPolicy, imp.egressAllow).mode,
          egressAllow: parseStoredPolicy(imp.egressPolicy, imp.egressAllow).allow,
          grants: grantLists.get(imp.id)?.grants ?? [],
          filteredGrants: grantLists.get(imp.id)?.filteredGrants ?? [],
          scopedGrants: copy.grants.flatMap((grant) => {
            const githubApp = copy.apps.find((app) => app.name === grant.secretName)?.githubApp;

            return grant.impId === imp.id && grant.scope !== null && githubApp !== undefined
              ? [
                  {
                    secret: grant.secretName,
                    filter: grant.filter,
                    scope: grant.scope,
                    clientId: githubApp.clientId,
                    permissions: githubApp.permissions ?? null,
                    repoPins: grant.repoPins,
                  },
                ]
              : [];
          }),
          grantsScoped: true,
          identityResetPending: imp.identityResetPending === 1,
          owner:
            imp.ownerIss === null || imp.ownerSub === null
              ? null
              : { iss: imp.ownerIss, sub: imp.ownerSub },
          project: imp.project,
          labels: imp.labels,
          servicePorts: imp.servicePorts,
          networks: copy.members
            .filter((member) => member.impId === imp.id)
            .map((member) => member.network),
          disk: BACKUP_TREE.buildDisk(imp.id),
          diskBytes: imp.diskBytes,
          usedBytes: readTreeUsedBytes(BACKUP_TREE.buildDisk(imp.id)),
          checkpoints: copy.checkpoints
            .filter(
              (checkpoint) => checkpoint.impId === imp.id && tree.checkpointIds.has(checkpoint.id),
            )
            .map((checkpoint) => ({
              id: checkpoint.id,
              label: checkpoint.label,
              createdAt: new Date(checkpoint.createdAt),
              disk: BACKUP_TREE.buildCheckpointDisk(imp.id, checkpoint.id),
              diskBytes: checkpoint.diskBytes,
              usedBytes: readTreeUsedBytes(BACKUP_TREE.buildCheckpointDisk(imp.id, checkpoint.id)),
            })),
        })),
      excluded: options.excluded,
      images: copy.images
        .filter((image) => tree.imageDigests.has(image.digest))
        .map((image) => ({
          name: image.name,
          ref: image.ref,
          digest: image.digest,
          source: image.source,
          sourceImp: image.sourceImp,
          arch: image.arch,
          sizeBytes: image.sizeBytes,
          dir: BACKUP_TREE.buildImageDir(image.digest),
        })),
      database: options.database,
    };
  };

  // `guard` runs once the storage gate admits the backup, before its first repository work
  const runBackup = async (guard?: LiveGuard): Promise<BackupRun> => {
    await diskBudget.requireRoom(0);

    return storageGate.join(async () => {
      await guard?.();

      return runJoinedBackup();
    });
  };

  const runJoinedBackup = async (): Promise<BackupRun> => {
    const started = performance.now();
    const runId = Bun.randomUUIDv7();

    await restic.setupRepository();

    // A lock a crashed prune left would block the run.
    await restic.unlock();

    const copyPath = join(paths.directoryPath, DATABASE_COPY_FILE);

    const copy = await readDatabaseCopy(deps.db, copyPath);

    const copies = new Map<string, DiskCopy>();

    const skipped: { name: string; reason: string }[] = [];

    const excluded = copy.imps
      .filter((imp) => imp.backup === 0)
      .map((imp) => ({
        id: imp.id,
        project: imp.project,
        name: imp.name,
        reason: NOT_BACKED_UP_REASON,
      }));

    for (const imp of copy.imps) {
      if (imp.backup === 0) {
        continue;
      }

      if (imp.state === 'creating') {
        skipped.push({ name: imp.name, reason: 'being created' });
        continue;
      }

      try {
        const made = await deps.imps.tryLockImpId(imp.id, (locked) =>
          locked === undefined
            ? Promise.reject(new Error('removed since the database copy'))
            : createCopy(locked, runId),
        );

        if (!made.ran) {
          skipped.push({ name: imp.name, reason: BUSY_REASON });

          getImpdLogger('backup').with({ imp: imp.name }).info('left out: {reason}', {
            reason: BUSY_REASON,
          });

          continue;
        }

        copies.set(imp.id, made.value);
      } catch (error) {
        skipped.push({ name: imp.name, reason: getErrorMessage(error) });

        getImpdLogger('backup')
          .with({ imp: imp.name })
          .warning('left out: {error}', { error: getErrorMessage(error) });
      }
    }

    const tree = await storage.openBackupTree({
      runId,
      imps: copy.imps
        .filter((imp) => copies.has(imp.id))
        .map((imp) => ({
          impId: imp.id,
          checkpoints: copy.checkpoints
            .filter((checkpoint) => checkpoint.impId === imp.id)
            .map((checkpoint) => ({ id: checkpoint.id, key: checkpoint.key })),
        })),
      images: copy.images.map((image) => ({ digest: image.digest, key: image.key })),
    });

    const database = deps.backup.database
      ? { file: BACKUP_TREE.database, sizeBytes: statSync(copyPath).size }
      : null;

    const manifest = readManifest({ runId, copy, copies, tree, excluded, database });

    try {
      mkdirSync(paths.tree, { recursive: true });

      await writeTreeDatabase(copyPath, database);

      writeFileSync(join(paths.tree, BACKUP_TREE.manifest), JSON.stringify(manifest, null, 2));

      const names = manifest.imps.map((imp) => imp.name);

      const summary = await restic.backup(paths.tree, [
        `run=${runId}`,
        ...names.map((name) => `imp=${name}`),
        ...excluded.map((imp) => `excluded=${imp.name}`),
      ]);

      writeState({ lastRunAt: readDate() });

      retry.failures = 0;

      if (deps.backup.forget) {
        await restic.forget(deps.backup.keep);
      }

      return {
        snapshotId: summary.snapshotId,
        imps: names,
        skipped,
        excluded: excluded.map((imp) => ({ name: imp.name, reason: imp.reason })),
        dataAddedBytes: summary.dataAddedBytes,
        durationMs: Math.round(performance.now() - started),
      };
    } finally {
      await tree.close();
    }
  };

  const writeTreeDatabase = async (
    copyPath: string,
    database: BackupManifest['database'],
  ): Promise<void> => {
    rmSync(join(paths.tree, dirname(BACKUP_TREE.database)), { recursive: true, force: true });

    if (database === null) {
      return;
    }

    const target = join(paths.tree, database.file);

    await diskBudget.withRoom(database.sizeBytes, () => {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(copyPath, target);
      chmodSync(target, 0o600);

      return Promise.resolve();
    });
  };

  const runCheck = async (subset: string): Promise<void> => {
    await restic.unlock();

    try {
      await restic.check(subset);

      writeState({ lastCheckAt: readDate(), lastCheckError: null });
    } catch (error) {
      const message = getErrorMessage(error);

      writeState({ lastCheckAt: readDate(), lastCheckError: message });

      getImpdLogger('backup').error('CHECK FAILED, the repository may be damaged: {message}', {
        message,
      });

      throw error;
    }
  };

  const runPrune = async (): Promise<void> => {
    try {
      await restic.unlock();
      await restic.prune();

      retry.pruneLocks = 0;

      writeState({ lastPruneAt: readDate() });
    } catch (error) {
      retry.pruneLocks = isResticLocked(error) ? retry.pruneLocks + 1 : 0;

      getImpdLogger('backup').error('PRUNE FAILED: {error}', { error: getErrorMessage(error) });
    }
  };

  const runMaintenance = async (): Promise<void> => {
    const state = readState();
    const at = now();

    if (deps.backup.forget && at - (state.lastPruneAt?.getTime() ?? 0) >= PRUNE_EVERY_MS) {
      retry.pruneLocks = 0;

      await runPrune();
    }

    if (at - (state.lastCheckAt?.getTime() ?? 0) >= CHECK_EVERY_MS) {
      await runCheck(CHECK_SUBSET).catch(() => {});
    }
  };

  return {
    runBackup: (guard) => runExclusive(() => runBackup(guard)),

    readStatus: async () => {
      const points = await restic.listSnapshots();

      const state = readState();

      return {
        points: points.map((point) => ({
          id: point.id,
          time: point.time,
          imps: point.tags.filter((tag) => tag.startsWith('imp=')).map((tag) => tag.slice(4)),
        })),
        lastRunAt: state.lastRunAt,
        lastPruneAt: state.lastPruneAt,
        lastCheck:
          state.lastCheckAt === null
            ? null
            : {
                at: state.lastCheckAt,
                ...(state.lastCheckError !== null && { error: state.lastCheckError }),
              },
      };
    },

    restoreBackup: (input, guard) =>
      runExclusive(async () => {
        await guard?.();

        return runRestore(restoreDeps, input);
      }),

    checkBackups: (subset, guard) =>
      runExclusive(async () => {
        await guard?.();

        return runCheck(subset ?? CHECK_SUBSET);
      }),

    removeCutOffRestore: () => removeCutOffRestore(restoreDeps, readState().restoringImpID),

    runScheduled: () =>
      runExclusive(async () => {
        if (!probeRunDue()) {
          if (retry.pruneLocks > 0 && retry.pruneLocks < PRUNE_LOCK_TRIES) {
            await runPrune();
          }

          return;
        }

        try {
          const run = await runBackup().catch((error: unknown) => {
            retry.failures += 1;
            retry.lastFailureAt = now();
            throw error;
          });

          retry.failures = 0;

          const skipped = run.skipped.length > 0 ? `, ${String(run.skipped.length)} left out` : '';

          getImpdLogger('backup').info(
            '{snapshotId}: {length} imps{skipped}, {dataAddedBytes} bytes added in {durationMs}ms',
            {
              snapshotId: run.snapshotId,
              length: String(run.imps.length),
              skipped,
              dataAddedBytes: String(run.dataAddedBytes),
              durationMs: String(run.durationMs),
            },
          );
        } finally {
          await runMaintenance();
        }
      }),
  };
}
