import { existsSync } from 'node:fs';
import * as z from 'zod';
import type { ImpDatabase } from '../../platform/db/open-database';
import { collectArtifactLeftovers } from '../../vm/storage/collect-artifact-leftovers';
import { readLiveStorage } from '../../vm/storage/read-live-storage';
import type { StorageBackend } from '../../vm/storage/storage-backend';

const PartsSchema = z.array(z.enum(['disk', 'vmstate', 'mem']));

// What a crash and a restart must never leave: a `ready` artifact that a tag or a holder names
// with a declared part missing, or, after one sweep that takes orphans, a folder or dataset that no row and no
// queued or running operation names. The sweep runs, so read this when the test is done.
export async function readArtifactInvariantBreaks(
  host: Readonly<{
    db: ImpDatabase;
    storage: Pick<StorageBackend, 'openPart' | 'readArtifactKeys' | 'dropUnnamed'>;
  }>,
): Promise<string[]> {
  await host.storage.dropUnnamed(() => readLiveStorage(host.db), {
    isDryRun: false,
    isOrphans: true,
  });

  const named = await host.db
    .selectFrom('artifacts')
    .select(['id', 'storage_key', 'parts'])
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
    for (const part of PartsSchema.parse(JSON.parse(row.parts))) {
      // a part that the backend cannot open has no files either
      const path = await host.storage.openPart(row.storage_key, part).catch(() => null);

      if (path === null || !existsSync(path)) {
        breaks.push(`artifact ${row.id} is tagged or held and its ${part} part is gone`);
      }
    }
  }

  const keys = await host.storage.readArtifactKeys('');
  const live = await readLiveStorage(host.db);

  const leftovers = collectArtifactLeftovers(keys, live);

  for (const key of [...leftovers.staging, ...leftovers.unknown]) {
    breaks.push(`${key} is stored and no row or running operation names it`);
  }

  return breaks;
}
