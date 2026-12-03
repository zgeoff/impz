import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { Hold } from './types';
import { writeHolder } from './write-holder';
import { writeTag } from './write-tag';

export async function writeHold(trx: ImpTransaction, artifactId: string, by: Hold): Promise<void> {
  if ('holder' in by) {
    await writeHolder(trx, artifactId, by.holder);

    return;
  }

  await writeTag(trx, artifactId, by.tag);
}
