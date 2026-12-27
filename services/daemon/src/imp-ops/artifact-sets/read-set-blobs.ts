import { collectIndexArtifactIDs } from '../../features/moves/sets/collect-index-artifact-ids';
import type { OciIndex } from '../../features/moves/sets/types';
import type { ArtifactRow } from '../../platform/db/artifact-row';
import type { ImpQueries } from '../../platform/db/open-database';
import type { ServedBlob } from './build-served-blobs';
import { readServedBlobs } from './read-served-blobs';
import { toStreamForm } from './to-stream-form';

// The artifacts that a set's index names, each in the form whose manifest digest the index lists:
// as sealed, or a move-disk as its `zfs-stream` form.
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

  return rows.flatMap((row) =>
    [row, toStreamForm(row)].filter(
      (form): form is ArtifactRow =>
        form !== null && form.digest !== null && listed.has(form.digest),
    ),
  );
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
