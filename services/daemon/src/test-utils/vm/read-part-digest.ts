import invariant from 'tiny-invariant';
import type { ImpQueries } from '../../platform/db/open-database';
import { parsePartDigests } from '../../vm/storage/artifacts/parse-part-digests';
import type { PartName } from '../../vm/storage/artifacts/types';

// the `sha256:` digest that the artifact's row stores for one of its parts
export async function readPartDigest(
  db: ImpQueries,
  artifactId: string,
  part: PartName,
): Promise<string> {
  const row = await db
    .selectFrom('artifacts')
    .select('part_digests')
    .where('id', '=', artifactId)
    .executeTakeFirst();

  const stored = parsePartDigests(row?.part_digests ?? null, [part]);
  const digest = stored?.parts[part]?.digest;

  invariant(digest !== undefined, `artifact ${artifactId} stores no digest for part ${part}`);

  return digest;
}
