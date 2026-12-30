import type { ImpDatabase } from '../../platform/db/open-database';
import { parseStorageKey } from '../../vm/storage/parse-storage-key';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { runArtifactRetention } from './run-artifact-retention';

// The folders or datasets that are stored with no hold, after one retention pass. It runs no sweep
// first, so it also lists the files that a cut left with no row.
export async function listUnheldFiles(
  host: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'readArtifactKeys' | 'removeArtifact'>;
  }>,
): Promise<string[]> {
  await runArtifactRetention(host);

  // a parent stays for its child, whose own hold is what keeps both
  const rows = await host.db
    .selectFrom('artifacts')
    .select('storage_key')
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom('file_holds')
            .select('file_holds.artifact_id')
            .whereRef('file_holds.artifact_id', '=', 'artifacts.id'),
        ),
        eb.exists(
          eb
            .selectFrom('artifacts as child')
            .select('child.id')
            .whereRef('child.parent_id', '=', 'artifacts.id'),
        ),
      ]),
    )
    .execute();

  const held = new Set(
    rows.flatMap((row) => {
      const parsed = parseStorageKey(row.storage_key);

      return parsed.kind === 'artifact' ? [parsed.key] : [];
    }),
  );

  const stored = await host.storage.readArtifactKeys('');

  return stored.filter((key) => !held.has(key));
}
