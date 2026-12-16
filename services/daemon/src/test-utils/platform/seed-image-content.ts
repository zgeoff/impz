import type { GuestArch } from '@impz/api';
import { sql } from 'kysely';
import type { SeedDeps } from './types';

interface ImageContentInput {
  readonly ref?: string;
  readonly digest?: string;
  readonly sizeBytes?: number;
  readonly arch?: GuestArch;
}

// An image artifact whose digest, ref, size or architecture differs from the one it was written
// with, as an image that the host has under another build would be.
export async function seedImageContent(
  deps: SeedDeps,
  artifactId: string,
  input: Readonly<ImageContentInput>,
): Promise<void> {
  await deps.db
    .updateTable('artifacts')
    .set({
      ...(input.digest !== undefined && { source_digest: input.digest }),
      ...(input.sizeBytes !== undefined && { size_bytes: input.sizeBytes }),
      meta: sql`json_set(
        coalesce(meta, '{}'),
        '$.ref', coalesce(${input.ref ?? null}, json_extract(meta, '$.ref')),
        '$.arch', coalesce(${input.arch ?? null}, json_extract(meta, '$.arch'))
      )`,
    })
    .where('id', '=', artifactId)
    .execute();

  if (input.ref !== undefined) {
    await deps.db
      .updateTable('artifact_tags')
      .set({ ref: input.ref })
      .where('artifact_id', '=', artifactId)
      .where('scope', '=', 'images')
      .execute();
  }
}
