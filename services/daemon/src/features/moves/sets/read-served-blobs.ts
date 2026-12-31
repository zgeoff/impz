import type { ArtifactRow } from '../../../platform/db/artifact-row';
import type { ImpQueries } from '../../../platform/db/open-database';
import { buildServedBlobs } from './build-served-blobs';
import type { ServedBlob } from './build-served-blobs';

// The blobs that these artifacts serve, by digest. An artifact that cannot serve, or whose parent
// cannot give a digest, adds none.
export async function readServedBlobs(
  db: ImpQueries,
  rows: readonly ArtifactRow[],
): Promise<Map<string, ServedBlob>> {
  const known = new Map(rows.map((row) => [row.id, row.digest]));

  const missing = rows.flatMap((row) =>
    row.parent_id === null || known.has(row.parent_id) ? [] : [row.parent_id],
  );

  if (missing.length > 0) {
    const parents = await db
      .selectFrom('artifacts')
      .select(['id', 'digest'])
      .where('id', 'in', missing)
      .execute();

    for (const parent of parents) {
      known.set(parent.id, parent.digest);
    }
  }

  const served = new Map<string, ServedBlob>();

  for (const row of rows) {
    const parentDigest = row.parent_id === null ? null : (known.get(row.parent_id) ?? null);

    if (row.parent_id !== null && parentDigest === null) {
      continue;
    }

    for (const blob of buildServedBlobs(row, parentDigest) ?? []) {
      served.set(blob.digest, blob);
    }
  }

  return served;
}
