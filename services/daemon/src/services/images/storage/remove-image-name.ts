import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { dropUnnamedImagePins } from './drop-unnamed-image-pins';

// Takes the name from these files, and leaves it when it has moved to others. The last name takes
// the pins with it.
export async function removeImageName(
  trx: ImpTransaction,
  filesID: string,
  name: string,
): Promise<void> {
  const dropped = await trx
    .deleteFrom('file_holds')
    .where('artifact_id', '=', filesID)
    .where('holder', '=', 'images')
    .where('label', '=', name)
    .returning('label')
    .executeTakeFirst();

  if (dropped !== undefined) {
    await trx.deleteFrom('image_names').where('name', '=', name).execute();

    await dropUnnamedImagePins(trx, filesID);
  }
}
