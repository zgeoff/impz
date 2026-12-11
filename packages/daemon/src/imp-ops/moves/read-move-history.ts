import type { ImpQueries } from '../../platform/db/open-database';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { Artifact } from '../../vm/storage/artifacts/types';

// The one `checkpoint-history` artifact among the ones a fetch holds, or undefined when the set
// carries none; the fetch refused a set that carries more than one
export async function readMoveHistory(
  db: ImpQueries,
  artifactIds: readonly string[],
): Promise<Artifact | undefined> {
  if (artifactIds.length === 0) {
    return undefined;
  }

  const row = await db
    .selectFrom('artifacts')
    .selectAll()
    .where('id', 'in', [...artifactIds])
    .where('kind', '=', 'checkpoint-history')
    .executeTakeFirst();

  return row === undefined ? undefined : toArtifact(row);
}
