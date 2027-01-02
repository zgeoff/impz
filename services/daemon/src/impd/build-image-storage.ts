import { withRefusableTransaction } from '../core/rows/with-refusable-transaction';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImageStorage } from '../services/images/types';
import { buildImageStore } from './build-image-store';
import { buildImageWrites } from './build-image-writes';

export function buildImageStorage(db: ImpDatabase): ImageStorage {
  return {
    ...buildImageStore(db),
    transact: (work) =>
      withRefusableTransaction(db, (trx, atMs) => work(buildImageWrites(trx), atMs)),
  };
}
