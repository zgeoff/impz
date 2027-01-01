import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { dropUnnamedImagePins } from './drop-unnamed-image-pins';

interface ImageNameDetail {
  // null keeps the name's ref, or takes the files' own for a new name
  readonly ref: string | null;
  readonly atMs: number;
}

// Points a name at files, and away from those that had it. The name keeps the time it was first
// written, and each alias of it follows, because an alias points at the name.
export async function writeImageName(
  trx: ImpTransaction,
  filesID: string,
  name: string,
  detail: Readonly<ImageNameDetail>,
): Promise<void> {
  const previous = await trx
    .deleteFrom('file_holds')
    .where('holder', '=', 'images')
    .where('label', '=', name)
    .returning('artifact_id')
    .executeTakeFirst();

  await trx
    .insertInto('file_holds')
    .values({ artifact_id: filesID, holder: 'images', label: name })
    .execute();

  if (previous !== undefined) {
    await dropUnnamedImagePins(trx, previous.artifact_id);
  }

  await trx
    .insertInto('image_names')
    .values((eb) => ({
      name,
      ref:
        detail.ref ??
        eb.fn.coalesce(
          eb.selectFrom('image_file_metadata').select('ref').where('files_id', '=', filesID),
          eb.val(''),
        ),
      created_at: detail.atMs,
    }))
    .onConflict((conflict) =>
      detail.ref === null
        ? conflict.column('name').doNothing()
        : conflict.column('name').doUpdateSet({ ref: detail.ref }),
    )
    .execute();
}
