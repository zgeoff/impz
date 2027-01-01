import { appendImpEvent } from '../../../platform/db/append-imp-event';
import { readImpById } from '../../../platform/db/list-imps';
import { captureImpBefore } from '../../../platform/db/observe-imp-writes';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { buildImpDiskHolder } from '../../files/artifacts/build-imp-disk-holder';

export async function removeImpRow(trx: ImpTransaction, id: string, at: number): Promise<boolean> {
  await captureImpBefore(trx, id);

  const imp = await readImpById(trx, id);

  if (imp === undefined) {
    return false;
  }

  // first, because the event has the imp's boot history, which goes with its row
  await appendImpEvent(trx, { ev: 'ImpRemoved', imp }, at);

  await trx.deleteFrom('imps').where('id', '=', id).execute();

  // the imp's labels and its holds go with its row, so retention takes each artifact that
  // nothing else keeps
  await trx.deleteFrom('artifact_tags').where('scope', '=', `imp:${id}`).execute();

  await trx
    .deleteFrom('artifact_holders')
    .where('holder', 'in', [`imp:${id}`, buildImpDiskHolder(id)])
    .execute();

  return true;
}
