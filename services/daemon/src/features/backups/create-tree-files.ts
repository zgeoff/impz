import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  readDatabaseBytes,
  removePartialCopy,
  writeScrubbedCopy,
} from '../../platform/db/write-database-copy';
import type { BackupManifest } from './backup-manifest';
import type { BackupPorts, BackupRoom } from './types';

interface TreeFilesDeps
  extends Pick<BackupPorts, 'layout' | 'paths'>, Pick<BackupRoom, 'withRoom'> {
  readonly db: ImpDatabase;
  readonly now: () => number;
}

export interface TreeFiles {
  readonly writeManifest: (manifest: BackupManifest) => void;
  readonly writeDatabase: () => Promise<BackupManifest['database']>;
  readonly removeDatabase: () => void;
}

// The files that a run writes into the tree itself, beside the disks that the storage backend puts
// there
export function createTreeFiles(deps: TreeFilesDeps): TreeFiles {
  const database = join(deps.paths.tree, deps.layout.database);

  const removeDatabase = (): void => {
    rmSync(dirname(database), { recursive: true, force: true });
  };

  // a run that a crash cut short leaves its copy of the database
  removeDatabase();

  // 9.0.0-rc.16 and before kept a copy here between two runs
  const older = join(deps.paths.directoryPath, 'db.sqlite');

  rmSync(older, { force: true });
  removePartialCopy(older);

  return {
    removeDatabase,

    // Only root reads it, since it can hold the hashes of the host's tokens.
    writeManifest: (manifest) => {
      const path = join(deps.paths.tree, deps.layout.manifest);

      rmSync(path, { force: true });
      writeFileSync(path, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    },

    writeDatabase: async () => {
      mkdirSync(dirname(database), { recursive: true, mode: 0o700 });

      const databaseBytes = await readDatabaseBytes(deps.db);

      // SQLite can keep the copied database, a rewrite, and a rollback journal during the scrub.
      await deps.withRoom(3 * databaseBytes, () => writeScrubbedCopy(deps.db, database, deps.now));

      return { path: deps.layout.database, sizeBytes: statSync(database).size };
    },
  };
}
