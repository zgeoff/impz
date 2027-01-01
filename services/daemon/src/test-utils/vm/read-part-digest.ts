import invariant from 'tiny-invariant';
import * as z from 'zod';
import { PartNameSchema } from '../../core/files/artifacts/part-name-schema';
import type { ImpQueries } from '../../platform/db/open-database';
import type { PartName } from '../../vm/storage/types';

const PartSchema = z.object({ digest: z.string() });
const PartDigestsSchema = z.object({ parts: z.partialRecord(PartNameSchema, PartSchema) });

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

  const stored = PartDigestsSchema.nullable().parse(JSON.parse(row?.part_digests ?? 'null'));
  const digest = stored?.parts[part]?.digest;

  invariant(digest !== undefined, `artifact ${artifactId} stores no digest for part ${part}`);

  return digest;
}
