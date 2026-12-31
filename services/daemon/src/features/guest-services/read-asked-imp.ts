import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { Ask } from '../../core/write-imp/ask';
import type { Imp } from '../../core/write-imp/imp';
import type { ImpReads } from './types';

// The imp as it is stored now, once the check of the ask lets it through.
export function readAskedImp(reads: ImpReads, ask: Ask): Promise<Imp | Refused> {
  return reads.transact(async (trx) => {
    const imp = await reads.readImp(ask.id, trx);

    if (imp === null) {
      return buildRefused('NOT_FOUND', 'The imp no longer exists.');
    }

    const refused = ask.by === 'impd' ? null : await ask.by(trx, imp);

    return refused ?? imp;
  });
}
