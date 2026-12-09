import type { ImpQueries } from '../../platform/db/open-database';
import { parsePartDigests } from '../../vm/storage/artifacts/parse-part-digests';
import { toArtifact } from '../../vm/storage/artifacts/to-artifact';
import type { Artifact } from '../../vm/storage/artifacts/types';

export interface MoveDisk {
  readonly artifact: Artifact;

  // the length of the disk part as its digest records it, which a sparse disk's allocated size
  // never states
  readonly logicalBytes: number;
}

// The one `move-disk` artifact among the ones a fetch holds, or why there is none
export async function readMoveDisk(
  db: ImpQueries,
  artifactIds: readonly string[],
): Promise<MoveDisk | string> {
  const rows =
    artifactIds.length === 0
      ? []
      : await db
          .selectFrom('artifacts')
          .selectAll()
          .where('id', 'in', [...artifactIds])
          .where('kind', '=', 'move-disk')
          .execute();

  const [row] = rows;

  if (row === undefined || rows.length > 1) {
    return `the set holds ${String(rows.length)} move-disk artifacts, and a move holds one`;
  }

  const artifact = toArtifact(row);
  const digests = parsePartDigests(row.part_digests, artifact.parts);
  const disk = digests?.parts.disk;

  if (disk === undefined) {
    return 'the move-disk artifact records no digest for its disk';
  }

  return { artifact, logicalBytes: disk.sizeBytes };
}
