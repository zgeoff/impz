import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { toStoredTag } from './to-stored-tag';
import type { Hold } from './types';

// a hold that is already gone is left alone, and no file goes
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

  await trx
    .deleteFrom('artifact_tags')
    .where('artifact_id', '=', artifactId)
    .where('scope', '=', stored.scope)
    .where('name', '=', stored.name)
    .execute();
}
