import type { Refused } from '../../../core/tables/refused';
import type { OpenTables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import { GENERATED_TABLES } from '../generated-tables';
import type { Rows } from '../generated-tables';

interface BrokerTableCore {
  readonly openTables: OpenTables<Rows['own'] & Rows['perImp']>;
  readonly transact: <T>(work: (trx: Trx) => Promise<T | Refused>) => Promise<T | Refused>;
}

export function openBrokerTables(core: BrokerTableCore) {
  return { tables: core.openTables<Rows>(GENERATED_TABLES), transact: core.transact };
}
