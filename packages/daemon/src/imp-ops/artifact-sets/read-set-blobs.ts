import type { ImpQueries } from '../../platform/db/open-database';
import type { ServedBlob } from './build-served-blobs';
import { ANNOTATION_ARTIFACT_ID } from './constants';
import { readServedBlobs } from './read-served-blobs';
import type { OciIndex } from './types';

// The blobs of a set's closure: each manifest that the index names, its config and its parts,
// served from the artifact that the manifest's ID names. A manifest whose artifact is gone, or
// whose digest differs, adds none.
export async function readSetBlobs(
  db: ImpQueries,
  index: Readonly<OciIndex>,
): Promise<Map<string, ServedBlob>> {
  const ids = index.manifests.flatMap((entry) => {
    const id = entry.annotations[ANNOTATION_ARTIFACT_ID];

    return id === undefined ? [] : [id];
  });

  if (ids.length === 0) {
    return new Map();
  }

  const rows = await db.selectFrom('artifacts').selectAll().where('id', 'in', ids).execute();

  const listed = new Set(index.manifests.map((entry) => entry.digest));

  return readServedBlobs(
    db,
    rows.filter((row) => row.digest !== null && listed.has(row.digest)),
  );
}
