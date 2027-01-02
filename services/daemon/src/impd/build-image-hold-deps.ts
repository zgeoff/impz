import { withImpSavepoint } from '../core/rows/with-imp-transaction';
import type { JoinedTransaction } from '../core/rows/with-imp-transaction';
import { withRefusableTransaction } from '../core/rows/with-refusable-transaction';
import type { FilesID } from '../core/tables/types';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImageHoldsDeps } from '../services/images/types';
import { buildFilesMissingError } from './build-files-missing-error';
import { buildImageWrites } from './build-image-writes';
import type { ImpdTables } from './types';

// what the core's tables do in a transaction that is open already
export interface SavedImageFiles<Holder extends string> extends Pick<
  ImageHoldsDeps<Holder>,
  'openHolds'
> {
  readonly dropFiles: (
    joined: JoinedTransaction,
    hold: Readonly<{ holder: Holder }>,
    id?: FilesID,
  ) => Promise<void>;
  readonly writeMetadata: (
    joined: JoinedTransaction,
    row: Parameters<ImpdTables['writeImageMetadata']>[1],
  ) => Promise<void>;
}

export function buildImageHoldDeps<Holder extends string>(
  db: ImpDatabase,
  saved: Readonly<SavedImageFiles<Holder>>,
): ImageHoldsDeps<Holder> {
  return {
    openHolds: saved.openHolds,
    buildFilesMissingError,
    probeUnpublished: async (holder) => {
      const pending = await db
        .selectFrom('file_holds')
        .select('artifact_id')
        .where('holder', '=', holder)
        .where('label', 'is', null)
        .executeTakeFirst();

      return pending !== undefined;
    },
    transact: (work) =>
      withRefusableTransaction(db, (trx, atMs) =>
        work(
          {
            ...buildImageWrites(trx),
            readUnpublished: async (files) => {
              const pending = await trx
                .selectFrom('artifacts')
                .innerJoin('file_holds', 'file_holds.artifact_id', 'artifacts.id')
                .leftJoin('image_file_metadata', 'image_file_metadata.files_id', 'artifacts.id')
                .select('image_file_metadata.files_id as published_id')
                .where('artifacts.id', '=', files.id)
                .where('artifacts.kind', '=', files.kind)
                .where('artifacts.state', '=', 'ready')
                .where('file_holds.holder', '=', files.holder)
                .where('file_holds.label', 'is', null)
                .executeTakeFirst();

              return pending === undefined
                ? undefined
                : { isPublished: pending.published_id !== null };
            },
            writeMetadata: (image) =>
              withImpSavepoint(trx, (joined) =>
                saved.writeMetadata(joined, {
                  files_id: image.filesID,
                  ref: image.ref,
                  arch: image.arch,
                  digest: image.digest,
                  received_digest: null,
                  source_imp_id: image.sourceImpID,
                  last_used_at: image.lastUsedAtMs,
                }),
              ),
            allowSeal: async (id) => {
              await trx
                .updateTable('artifacts')
                .set({ seal_deferred: 0 })
                .where('id', '=', id)
                .where('seal_deferred', '=', 1)
                .execute();
            },
            dropFiles: (hold, id) =>
              withImpSavepoint(trx, (joined) => saved.dropFiles(joined, hold, id)),
          },
          atMs,
        ),
      ),
  };
}
