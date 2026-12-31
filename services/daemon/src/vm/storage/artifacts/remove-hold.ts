import { removeImageName } from '../../../platform/db/remove-image-name';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { toStoredTag } from './to-stored-tag';
import type { Hold } from './types';

export async function removeHold(trx: ImpTransaction, artifactId: string, by: Hold): Promise<void> {
  if ('holder' in by) {
    await trx
      .deleteFrom('artifact_holders')
      .where('artifact_id', '=', artifactId)
      .where('holder', '=', by.holder)
      .execute();

    return;
  }

  const stored = toStoredTag(by.tag);

  if (stored.scope === 'images') {
    await removeImageName(trx, artifactId, stored.name);

    return;
  }

  await trx
    .deleteFrom('file_holds')
    .where('artifact_id', '=', artifactId)
    .where('holder', '=', stored.scope)
    .where('label', '=', stored.name)
    .execute();
}
