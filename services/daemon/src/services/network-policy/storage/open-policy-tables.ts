import type { Refused } from '../../../core/tables/refused';
import type { OpenTables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import { GENERATED_TABLES } from '../generated-tables';
import type { Right, Rows } from '../generated-tables';

interface PolicyTableCore {
  readonly openTables: OpenTables<Rows['own'] & Rows['perImp']>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
}

export type PolicyTables = ReturnType<typeof openPolicyTables>;

export function openPolicyTables(core: PolicyTableCore) {
  return {
    tables: core.openTables<Rows, Right>(GENERATED_TABLES),
    transact: core.transact,
  };
}
