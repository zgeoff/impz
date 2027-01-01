import type { ImpDatabase } from '../../platform/db/open-database';
import { readImageByName } from '../../services/images/storage/create-image';
import type { ImageRecord } from '../../services/images/storage/image-record';
import { readImageInUse } from '../../services/images/storage/read-image-in-use';
import type { SavedImage } from './types';

// The image here that an imp of a backup was made from. An image can have several names, and the imp
// keeps its own when the image still has it.
export async function readRestoredImage(
  db: ImpDatabase,
  saved: Pick<SavedImage, 'digest' | 'name'>,
  now: number,
): Promise<ImageRecord | undefined> {
  const image = await readImageInUse(db, [saved.digest], now);
  const named = await readImageByName(db, saved.name);

  return named !== undefined && named.id === image?.id ? named : image;
}
