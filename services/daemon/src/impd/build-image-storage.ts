import type { ImpDatabase } from '../platform/db/open-database';
import { withImpTransaction } from '../platform/db/with-imp-transaction';
import type { ImageStorage } from '../services/images/types';
import { buildImageStore } from './build-image-store';
import { buildImageWrites } from './build-image-writes';

export function buildImageStorage(db: ImpDatabase): ImageStorage {
  return {
    ...buildImageStore(db),
    transact: (work) => withImpTransaction(db, (trx, atMs) => work(buildImageWrites(trx), atMs)),
  };
}
