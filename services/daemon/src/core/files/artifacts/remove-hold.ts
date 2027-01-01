import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { toStoredTag } from './to-stored-tag';
import type { Hold } from './types';

export async function removeHold(trx: ImpTransaction, artifactId: string, by: Hold): Promise<void> {
  if ('holder' in by) {
    await trx
      .deleteFrom('file_holds')
      .where('artifact_id', '=', artifactId)
      .where('holder', '=', by.holder)
      .where('label', 'is', null)
      .execute();

    return;
  }

  const stored = toStoredTag(by.tag);

  await trx
    .deleteFrom('file_holds')
    .where('artifact_id', '=', artifactId)
    .where('holder', '=', stored.scope)
    .where('label', '=', stored.name)
    .execute();
}
