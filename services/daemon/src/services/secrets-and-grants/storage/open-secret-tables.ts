import type { Refused } from '../../../core/tables/refused';
import type { OpenTables } from '../../../core/tables/tables';
import type { Trx } from '../../../core/tables/types';
import type { ImpQueries } from '../../../platform/db/open-database';
import { GENERATED_TABLES } from '../generated-tables';
import type { Right, Rows } from '../generated-tables';

interface SecretTableCore {
  readonly openTables: OpenTables<Rows['own'] & Rows['perImp']>;
  readonly transact: <T>(
    work: (trx: Trx, atMs: number) => Promise<T | Refused>,
  ) => Promise<T | Refused>;
  readonly readLegacyQueries: (trx: Trx) => ImpQueries;
}

export function openSecretTables(core: SecretTableCore) {
  return {
    tables: core.openTables<Rows, Right>(GENERATED_TABLES),
    transact: core.transact,
    readLegacyQueries: core.readLegacyQueries,
  };
}
