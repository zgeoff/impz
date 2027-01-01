import type { ImpQueries } from '../platform/db/open-database';
import { countImpsUsingImage } from '../services/images/storage/count-imps-using-image';
import {
  listImages,
  readImageArtifactByDigest,
  readImageByDigest,
  readImageByName,
  updateImageUse,
} from '../services/images/storage/create-image';
import { listEvictableImages } from '../services/images/storage/list-evictable-images';
import { listImageAliases } from '../services/images/storage/list-image-aliases';
import { listNamelessImages } from '../services/images/storage/list-nameless-images';
import { probeImageAlias } from '../services/images/storage/probe-image-alias';
import { readImageByAlias } from '../services/images/storage/read-image-by-alias';
import { updateImpImageUse } from '../services/images/storage/update-imp-image-use';
import type { ImageStore } from '../services/images/types';

// The rows that the images service reads through one connection
export function buildImageStore(db: ImpQueries): ImageStore {
  return {
    queries: db,
    listImages: () => listImages(db),
    listNamelessImages: () => listNamelessImages(db),
    readImageByName: (name) => readImageByName(db, name),
    readImageByAlias: (alias) => readImageByAlias(db, alias),
    readImageByDigest: (digests) => readImageByDigest(db, digests),
    readImageArtifactByDigest: (digests) => readImageArtifactByDigest(db, digests),
    listImageAliases: (names) => listImageAliases(db, names),
    probeImageAlias: (name) => probeImageAlias(db, name),
    countImpsUsingImage: (name) => countImpsUsingImage(db, name),
    listUsedNames: async () => {
      const imps = await db.selectFrom('imps').select('image_name').distinct().execute();

      return imps.map((imp) => imp.image_name).filter((name) => name !== null);
    },
    listEvictableImages: (unused) => listEvictableImages(db, unused),
    updateImageUse: (column, values, atMs) => updateImageUse(db, column, values, atMs),
    updateImpImageUse: (atMs) => updateImpImageUse(db, atMs),
  };
}
