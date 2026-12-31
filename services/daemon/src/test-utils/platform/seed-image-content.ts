import type { GuestArch } from '@impz/api';
import { toExactOptional } from '@zgeoff/std';
import type { SeedDeps } from './types';

interface ImageContentInput {
  readonly ref?: string;
  readonly digest?: string;

  // the digest that the other host recorded for its own copy
  readonly receivedDigest?: string;
  readonly sizeBytes?: number;
  readonly arch?: GuestArch;
}

// An image whose digest, ref, size or architecture differs from the one it was written with, as an
// image that the host has under another build would be.
export async function seedImageContent(
  deps: SeedDeps,
  artifactId: string,
  input: Readonly<ImageContentInput>,
): Promise<void> {
  if (input.sizeBytes !== undefined) {
    await deps.db
      .updateTable('artifacts')
      .set({ size_bytes: input.sizeBytes })
      .where('id', '=', artifactId)
      .execute();
  }

  const content = toExactOptional({
    ref: input.ref,
    digest: input.digest,
    received_digest: input.receivedDigest,
    arch: input.arch,
  });

  if (Object.keys(content).length > 0) {
    await deps.db
      .updateTable('image_file_metadata')
      .set(content)
      .where('files_id', '=', artifactId)
      .execute();
  }

  if (input.ref !== undefined) {
    await deps.db
      .updateTable('image_names')
      .set({ ref: input.ref })
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('file_holds')
            .select('artifact_id')
            .where('artifact_id', '=', artifactId)
            .where('holder', '=', 'images')
            .whereRef('label', '=', 'image_names.name'),
        ),
      )
      .execute();
  }
}
