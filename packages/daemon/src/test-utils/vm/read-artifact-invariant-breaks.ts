import { existsSync } from 'node:fs';
import type { ImpDatabase } from '../../platform/db/open-database';
import { collectArtifactLeftovers } from '../../vm/storage/collect-artifact-leftovers';
import { readLiveStorage } from '../../vm/storage/read-live-storage';
import type { StorageBackend } from '../../vm/storage/storage-backend';

// What a crash and a restart must never leave: a `ready` artifact that a tag or a holder names
// with no files, or, after one sweep that takes orphans, a folder or dataset that no row and no
// queued or running operation names. The sweep runs, so read this when the test is done.
export async function readArtifactInvariantBreaks(
  host: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'openPart' | 'readArtifactKeys' | 'dropUnnamed'>;
  }>,
): Promise<string[]> {
  const named = await host.db
    .selectFrom('artifacts')
    .select(['id', 'storage_key'])
    .where('state', '=', 'ready')
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom('artifact_tags')
            .select('artifact_tags.artifact_id')
            .whereRef('artifact_tags.artifact_id', '=', 'artifacts.id'),
        ),
        eb.exists(
          eb
            .selectFrom('artifact_holders')
            .select('artifact_holders.artifact_id')
            .whereRef('artifact_holders.artifact_id', '=', 'artifacts.id'),
        ),
      ]),
    )
    .execute();

  const breaks: string[] = [];

  for (const row of named) {
    const path = await host.storage.openPart(row.storage_key, 'disk');

    if (!existsSync(path)) {
      breaks.push(`artifact ${row.id} is tagged or held and its files are gone`);
    }
  }

  const live = await readLiveStorage(host.db);

  await host.storage.dropUnnamed(live, { isDryRun: false, isOrphans: true });

  const keys = await host.storage.readArtifactKeys('');

  const leftovers = collectArtifactLeftovers(keys, live);

  for (const key of [...leftovers.staging, ...leftovers.unknown]) {
    breaks.push(`${key} is stored and no row or running operation names it`);
  }

  return breaks;
}
