import type { ImpTransaction } from '../../../platform/db/open-database';
import { appendImpEvent } from '../../events/append-imp-event';
import { buildImpDiskHolder } from '../../files/artifacts/build-imp-disk-holder';
import { readImpById } from '../../rows/list-imps';
import { captureImpBefore } from '../../rows/observe-imp-writes';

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
  await trx
    .deleteFrom('file_holds')
    .where('holder', 'in', [`imp:${id}`, buildImpDiskHolder(id)])
    .execute();

  return true;
}
