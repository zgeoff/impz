import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { readImageByName, updateImageUse } from './create-image';
import type { ImageRecord } from './image-record';

// false when the image's name belongs to other files by now, or to none, and then it writes nothing
export async function writeImageUse(
  trx: ImpTransaction,
  image: Pick<ImageRecord, 'id' | 'name'>,
  atMs: number,
): Promise<boolean> {
  const named = await readImageByName(trx, image.name);

  if (named?.id !== image.id) {
    return false;
  }

  await updateImageUse(trx, 'id', [image.id], atMs);

  return true;
}
