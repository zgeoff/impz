import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';

// A pin that no name is left to unpin would keep the files for good, so it goes with the last name.
export async function dropUnnamedImagePins(trx: ImpTransaction, filesID: string): Promise<void> {
  const remaining = await trx
    .selectFrom('file_holds')
    .select('label')
    .where('artifact_id', '=', filesID)
    .where('holder', '=', 'images')
    .executeTakeFirst();

  if (remaining === undefined) {
    await trx
      .deleteFrom('file_holds')
      .where('artifact_id', '=', filesID)
      .where('holder', 'like', 'pin:%')
      .execute();
  }
}
