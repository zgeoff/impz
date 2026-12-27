import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { decideImpChange } from './decide-imp-change';
import type { ImpFact } from './types';
import { writeImpStateChange } from './update-imp-state';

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
