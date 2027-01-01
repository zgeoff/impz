import type { ImpLogEntry } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { Imp } from '../write-imp/imp';
import { readImpOfRow } from '../write-imp/read-core-imp';
import type { Activity } from '../write-imp/read-core-imp';
import { toCoreFact } from './to-core-fact';

// what the core's view of an imp holds and the imp's row doesn't
type ImpPart = Pick<Imp, 'coldBoots' | 'isBusy' | 'uses'>;

interface CorePart {
  readonly imp: ImpPart | null;
  readonly was: ImpPart | null;
}

// What the core's own reader needs beside an entry. Null for an entry that is no fact of the core's.
export async function readCorePart(
  trx: ImpTransaction,
  entry: Readonly<ImpLogEntry>,
  activity: Activity,
): Promise<CorePart | null> {
  const fact = toCoreFact(entry);

  if (fact === null) {
    return null;
  }

  return {
    imp: await readImpPart(trx, fact.imp, activity),
    was: await readImpPart(trx, fact.was, activity),
  };
}

async function readImpPart(
  trx: ImpTransaction,
  record: ImpRecord | null,
  activity: Activity,
): Promise<ImpPart | null> {
  if (record === null) {
    return null;
  }

  const imp = await readImpOfRow(trx, record, activity);

  return { coldBoots: imp.coldBoots, isBusy: imp.isBusy, uses: imp.uses };
}
