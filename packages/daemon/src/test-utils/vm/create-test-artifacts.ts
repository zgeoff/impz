import { Database } from 'bun:sqlite';
import { onTestFinished } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOperationRunner } from '@impz/durable';
import { openDatabase } from '../../platform/db/open-database';
import { createArtifactOperation } from '../../vm/storage/artifacts/create-artifact-operation';
import { createArtifactRetention } from '../../vm/storage/artifacts/create-artifact-retention';
import { createArtifactService } from '../../vm/storage/artifacts/create-artifact-service';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// The artifact tables, the create operation and its service on a database and an XFS data dir of
// their own, both removed when the test ends. `createStack` makes another process over the same
// database and files, which a test uses to stand in for a restart.
export async function createTestArtifacts() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-artifacts-test-'));
  const db = await openDatabase(new Database(':memory:'));

  onTestFinished(async () => {
    await db.destroy();

    await rm(dataDir, { recursive: true, force: true });
  });

  const storage = createXfsBackend({
    dataDir,
    cloneFile: (source, target) => {
      writeFileSync(target, readFileSync(source));

      return Promise.resolve();
    },
  });

  const createStack = (
    stackStorage: Pick<
      StorageBackend,
      'writeArtifactTree' | 'captureArtifactDisk' | 'renameArtifact' | 'removeArtifact'
    > = storage,
  ) => {
    const operation = createArtifactOperation({
      db,
      storage: stackStorage,
      writeTree: (path, directory) => {
        writeFileSync(join(directory, 'rootfs.ext4'), readFileSync(path));

        return Promise.resolve();
      },
      now: Date.now,
    });

    const runner = createOperationRunner({
      withTransaction: (run) => db.transaction().execute(run),
      definitions: [operation.definition],
      changes: db.log.changes,
      now: Date.now,
      log: { warning: () => {} },
    });

    const artifacts = createArtifactService({
      db,
      now: Date.now,
      findRunner: () => runner,
      createOperation: operation.definition,
    });

    return {
      operation,
      runner,
      artifacts,
      retention: createArtifactRetention({ db, storage: stackStorage }),
    };
  };

  return {
    db,
    dataDir,
    storage,
    ...createStack(),
    createStack,
    reconcilerContext: {
      signal: new AbortController().signal,
      log: { warning: () => {} },
      startOperation: () => Promise.reject(new Error('the retention starts no operation')),
    },
    seedImpDisk: (impId: string, content: string) => {
      const disk = storage.resolveImpPaths(impId).disk;

      mkdirSync(join(disk, '..'), { recursive: true });
      writeFileSync(disk, content);
    },
    seedTarFile: (name: string, content: string) => {
      const path = join(dataDir, name);

      writeFileSync(path, content);

      return path;
    },
    readStoredKeys: (): string[] => {
      const directory = join(dataDir, 'artifacts');

      return existsSync(directory) ? readdirSync(directory).toSorted() : [];
    },
    readStoredNames: (key: string): string[] | null => {
      const directory = join(dataDir, 'artifacts', key);

      return existsSync(directory) ? readdirSync(directory).toSorted() : null;
    },
    readStoredFile: (key: string, name: string): string =>
      readFileSync(join(dataDir, 'artifacts', key, name), 'utf8'),
  };
}
