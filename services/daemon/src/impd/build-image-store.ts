import type { ImpQueries } from '../platform/db/open-database';
import type { ImageStore } from '../services/images/types';
import { countImpsUsingImage } from './images/count-imps-using-image';
import {
  listImages,
  readImageArtifactByDigest,
  readImageByDigest,
  readImageByName,
  updateImageUse,
} from './images/create-image';
import { listEvictableImages } from './images/list-evictable-images';
import { listImageAliases } from './images/list-image-aliases';
import { listNamelessImages } from './images/list-nameless-images';
import { probeImageAlias } from './images/probe-image-alias';
import { readImageByAlias } from './images/read-image-by-alias';
import { updateImpImageUse } from './images/update-imp-image-use';

// The rows that the images service reads through one connection
export function buildImageStore(db: ImpQueries): ImageStore {
  return {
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
