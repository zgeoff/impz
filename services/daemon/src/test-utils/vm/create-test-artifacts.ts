import { onTestFinished } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createOperationRunner } from '@impz/durable';
import type { JsonValue, OperationDefinition, OperationRunner } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { toRefusalError } from '../../api/to-refusal-error';
import { loadConfig } from '../../config';
import { createArtifactOperation } from '../../core/files/artifacts/create-artifact-operation';
import { createArtifactRetention } from '../../core/files/artifacts/create-artifact-retention';
import { createArtifactSealer } from '../../core/files/artifacts/create-artifact-sealer';
import { createArtifactService } from '../../core/files/artifacts/create-artifact-service';
import type { RunPartHashes } from '../../core/files/artifacts/run-part-hashes';
import type {
  Artifact,
  CreateArtifactRequest,
  CreateArtifactResult,
} from '../../core/files/artifacts/types';
import type { ImpTransaction } from '../../platform/db/open-database';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { writeTarRootfs } from '../../services/images/rootfs/write-tar-rootfs';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { writeDiskPart } from '../../vm/storage/write-disk-part';
import { seedMigratedArtifact } from './seed-migrated-artifact';
import { seedRemovingArtifact } from './seed-removing-artifact';

type ArtifactStorage = Pick<
  StorageBackend,
  | 'writeArtifactTree'
  | 'captureArtifactDisk'
  | 'renameArtifact'
  | 'openPart'
  | 'readPartState'
  | 'removeArtifact'
>;

interface StackOptions {
  readonly storage?: ArtifactStorage;
  readonly writeTree?: (path: string, directory: string, config: JsonValue | null) => Promise<void>;

  readonly withTransaction?: <T>(run: (trx: ImpTransaction) => Promise<T>) => Promise<T>;

  readonly afterRun?: () => Promise<void>;

  readonly hashParts?: RunPartHashes;
  readonly triggerSeal?: () => void;

  // more operations for the runner, such as the sets' publish and fetch
  readonly definitions?: readonly OperationDefinition<JsonValue, ImpTransaction>[];
}

// impd's own limits, so a test's image tree passes where production's would.
const DEFAULT_BUILD = loadConfig({}).build;

export async function createTestArtifacts(
  options: Readonly<{
    buildStorage?: (dataDir: string) => StorageBackend;

    // the folder that holds the data directory, such as a small real filesystem
    parentDir?: string;
  }> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(options.parentDir ?? tmpdir(), 'impd-artifacts-test-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const clock = createFakeClock({ startMs: Date.UTC(2026, 0, 1) });

  const db = await openMigratedCopy(clock.now);

  stack.defer(() => db.destroy());

  const storage =
    options.buildStorage?.(dataDir) ??
    createXfsBackend({
      run: runCommand,
      dataDir,
      now: clock.now,
      cloneFile: (source, target) => {
        writeFileSync(target, readFileSync(source));

        return Promise.resolve();
      },
    });

  const artifactsDir = buildArtifactsDir(dataDir);

  const publishingKeys = new Set<string>();

  const createStack = (stackOptions: StackOptions = {}) => {
    const stackStorage = stackOptions.storage ?? storage;

    const operation = createArtifactOperation({
      db,
      storage: stackStorage,
      writeTree:
        stackOptions.writeTree ??
        (async (tarPath, directory, config) => {
          const refused = await writeTarRootfs(
            tarPath,
            directory,
            { maxBytes: DEFAULT_BUILD.imageMaxBytes, maxFiles: DEFAULT_BUILD.imageMaxFiles },
            { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer, config },
          );

          if (refused !== null) {
            throw toRefusalError(refused);
          }
        }),
      writeFiles: writeDiskPart,
      now: clock.now,
    });

    const runner = createOperationRunner({
      pause: () => Promise.resolve(),
      ids: buildTimeSortedIds(),
      withTransaction: stackOptions.withTransaction ?? ((run) => db.transaction().execute(run)),
      definitions: [operation.definition, ...(stackOptions.definitions ?? [])],
      changes: db.log.changes,
      now: clock.now,
      log: { warning: () => {} },
    });

    const retention = createArtifactRetention({ db, storage: stackStorage });

    const sealer = createArtifactSealer({
      run: runCommand,
      db,
      storage: stackStorage,
      now: clock.now,
      ...(stackOptions.hashParts !== undefined && { hashParts: stackOptions.hashParts }),
    });

    const serviceRunner: OperationRunner<ImpTransaction> = {
      ...runner,
      run: async (id) => {
        await runner.run(id);
        await stackOptions.afterRun?.();
      },
    };

    const artifacts = createArtifactService({
      db,
      storage: stackStorage,
      now: clock.now,
      publishingKeys,
      findRunner: () => serviceRunner,
      createOperation: operation.definition,
      markLive: operation.markLive,
      forgetLive: operation.forgetLive,
      takeRefusal: operation.takeRefusal,
      takeFailure: operation.takeFailure,
      sealer,
      triggerSeal: stackOptions.triggerSeal ?? (() => {}),
    });

    return {
      operation,
      runner,
      artifacts,
      retention,
      sealer,
      reconcilerContext: {
        signal: new AbortController().signal,
        log: { warning: () => {} },
        startOperation: () => Promise.reject(new Error('no reconciler here starts an operation')),
      },
    };
  };

  const base = createStack();

  // retention on a disk that refuses each removal, so a row that it marks `removing` stays
  const refusedRetention = createArtifactRetention({
    db,
    storage: { removeArtifact: () => Promise.reject(new Error('the removal is refused')) },
  });

  return {
    db,
    dataDir,
    clock,
    storage,
    publishingKeys,
    ...base,
    createStack,
    refusedRetention,
    seed: {
      migratedArtifact: (input?: Partial<CreateArtifactRequest>) =>
        seedMigratedArtifact({ db, artifacts: base.artifacts }, input),

      removingArtifact: (input?: Partial<CreateArtifactRequest>) =>
        seedRemovingArtifact(
          {
            db,
            artifacts: base.artifacts,
            retention: refusedRetention,
            reconcilerContext: base.reconcilerContext,
          },
          input,
        ),

      impDisk: async (impId: string, content: string) => {
        await storage.createImpDisk(impId, { kind: 'empty' });

        writeFileSync(storage.resolveImpPaths(impId).disk, content);
      },

      tarArchive: async (name: string, files: Readonly<Record<string, string>>) => {
        const tree = join(dataDir, `${name}-tree`);

        for (const [file, content] of Object.entries(files)) {
          mkdirSync(dirname(join(tree, file)), { recursive: true });
          writeFileSync(join(tree, file), content);
        }

        const path = join(dataDir, name);

        await runChecked(['tar', '-cf', path, '-C', tree, '.'], {}, runCommand);

        return path;
      },
    },

    stop: () => new Promise<never>(() => {}),

    requireCreated: (result: CreateArtifactResult): Artifact => {
      invariant(result.kind === 'created', 'the create was refused');

      return result.artifact;
    },

    // Makes the artifacts folder refuse a removal, as a disk that goes read-only would. A removal
    // as root still works, so a test that needs the refusal skips as root.
    blockRemoval: () => {
      mkdirSync(artifactsDir, { recursive: true });
      chmodSync(artifactsDir, 0o500);

      stack.defer(() => {
        chmodSync(artifactsDir, 0o700);
      });
    },

    allowRemoval: () => {
      chmodSync(artifactsDir, 0o700);
    },

    readStoredKeys: (): string[] =>
      existsSync(artifactsDir) ? readdirSync(artifactsDir).toSorted() : [],

    readStoredNames: (key: string): string[] | null => {
      const directory = join(artifactsDir, key);

      return existsSync(directory) ? readdirSync(directory).toSorted() : null;
    },

    readStoredFile: (key: string, name: string): string =>
      readFileSync(join(artifactsDir, key, name), 'utf8'),

    readExt4File: (image: string, path: string): Promise<string> =>
      runChecked(['debugfs', '-R', `cat ${path}`, image], {}, runCommand),
  };
}
