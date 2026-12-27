import type { ImpRecord } from '../../platform/db/list-imps';
import { writeImpStateChange } from '../../platform/db/update-imp-state';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { decideImpChange } from './decide-imp-change';
import type { ImpFact } from './types';

interface ImpFactWrite {
  readonly id: string;
  readonly at: number;
  readonly fact: ImpFact;
}

export function writeImpFact(trx: ImpTransaction, write: ImpFactWrite): Promise<ImpRecord | null> {
  return writeImpStateChange(trx, {
    id: write.id,
    at: write.at,
    change: (imp) => decideImpChange(imp, write.fact),
  });
}
