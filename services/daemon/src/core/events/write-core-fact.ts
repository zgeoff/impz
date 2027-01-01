import type { ImpLogEntry } from '../../platform/db/imp-log-entry';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { readImpOfRow } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { appendCoreEvent } from './append-core-event';
import { toCoreFact } from './to-core-fact';

// It answers false for an entry that is no fact of the core's.
export async function writeCoreFact(
  trx: ImpTransaction,
  entry: Readonly<ImpLogEntry>,
  atMs: number,
  activity: Activity,
): Promise<boolean> {
  const fact = toCoreFact(entry);

  if (fact === null) {
    return false;
  }

  const imp = fact.imp === null ? null : await readImpOfRow(trx, fact.imp, activity);
  const was = fact.was === null ? null : await readImpOfRow(trx, fact.was, activity);

  await appendCoreEvent(trx, atMs, { ...fact.event, imp, was });

  return true;
}
