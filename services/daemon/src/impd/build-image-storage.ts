import type { ImpDatabase } from '../platform/db/open-database';
import type { ImageStorage } from '../services/images/types';
import { buildImageStore } from './build-image-store';
import { buildImageWrites } from './build-image-writes';
import { withImageTransaction } from './with-image-transaction';

export function buildImageStorage(db: ImpDatabase): ImageStorage {
  return {
    ...buildImageStore(db),
    transact: (work) => withImageTransaction(db, (trx, atMs) => work(buildImageWrites(trx), atMs)),
  };
}
