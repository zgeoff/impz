import { GuestArchSchema } from '@impz/api';
import * as z from 'zod';
import { readHostGuestArch } from '../../../platform/arch/read-host-guest-arch';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { ArtifactCreateParams } from './types';

const ImageMetaSchema = z.object({
  ref: z.string().default(''),
  arch: GuestArchSchema.optional(),
  receivedDigest: z.string().optional(),
  sourceImpID: z.string().optional(),
});

// Writes what the images service knows of an image's files, in the commit that adds the files.
export async function writeImageRow(
  trx: ImpTransaction,
  params: Readonly<Pick<ArtifactCreateParams, 'artifactId' | 'meta' | 'sourceDigest'>>,
  atMs: number,
): Promise<void> {
  const meta = ImageMetaSchema.parse(params.meta ?? {});

  await trx
    .insertInto('image_file_metadata')
    .values({
      files_id: params.artifactId,
      ref: meta.ref,
      arch: meta.arch ?? readHostGuestArch(),
      digest: params.sourceDigest ?? params.artifactId,
      received_digest: meta.receivedDigest ?? null,
      source_imp_id: meta.sourceImpID ?? null,
      last_used_at: atMs,
    })
    .execute();
}
