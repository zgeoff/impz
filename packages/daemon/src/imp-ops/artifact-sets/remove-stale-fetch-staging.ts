import type { ImpQueries } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { collectStaleFetchStaging } from './collect-stale-fetch-staging';
import { FETCH_STAGE_PREFIX } from './constants';

// Runs at startup, before the runner resumes anything. An operation that is open resumes with its
// staging, and a crash that came before the operation's undo record leaves staging that no undo
// reaches.
export async function removeStaleFetchStaging(
  db: ImpQueries,
  storage: Pick<StorageBackend, 'readArtifactKeys' | 'removeArtifact'>,
): Promise<number> {
  const keys = await storage.readArtifactKeys(FETCH_STAGE_PREFIX);

  const open = await db
    .selectFrom('operations')
    .select('id')
    .where('state', 'in', ['queued', 'running'])
    .execute();

  const stale = collectStaleFetchStaging(keys, new Set(open.map((row) => row.id)));

  for (const key of stale) {
    await storage.removeArtifact(key);
  }

  if (stale.length > 0) {
    getImpdLogger('artifact').info('removed {count} staged artifact(s) of fetches that ended', {
      count: stale.length,
    });
  }

  return stale.length;
}
