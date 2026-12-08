import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ServedBlob } from './build-served-blobs';
import { collectIndexArtifactIDs } from './collect-index-artifact-ids';
import { readServedBlobs } from './read-served-blobs';
import type { OciIndex } from './types';

// The artifacts that a set's index names, whose manifest digest the index lists.
export async function readSetArtifacts(
  db: ImpQueries,
  index: Readonly<OciIndex>,
): Promise<ArtifactRow[]> {
  const ids = collectIndexArtifactIDs(index);

  if (ids.length === 0) {
    return [];
  }

  const rows = await db.selectFrom('artifacts').selectAll().where('id', 'in', ids).execute();

  const listed = new Set(index.manifests.map((entry) => entry.digest));

  return rows.filter((row) => row.digest !== null && listed.has(row.digest));
}

// The blobs of a set's closure: each manifest that the index names, its config and its parts,
// served from the artifact that the manifest's ID names. A manifest whose artifact is gone, or
// whose digest differs, adds none.
export async function readSetBlobs(
  db: ImpQueries,
  index: Readonly<OciIndex>,
): Promise<Map<string, ServedBlob>> {
  const rows = await readSetArtifacts(db, index);

  return readServedBlobs(db, rows);
}
