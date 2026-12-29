import type { GuestArch } from '@impz/api';
import type { ImpTransaction } from './with-imp-transaction';

interface ImageFileMetadata {
  readonly filesID: string;
  readonly ref: string;
  readonly arch: GuestArch;
}

export async function writeImageFileMetadata(
  trx: ImpTransaction,
  metadata: Readonly<ImageFileMetadata>,
): Promise<void> {
  await trx
    .insertInto('image_file_metadata')
    .values({ files_id: metadata.filesID, ref: metadata.ref, arch: metadata.arch })
    .execute();
}
