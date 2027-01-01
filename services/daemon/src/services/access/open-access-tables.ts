import type { ImpAttributes } from '@impz/api';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { Trx } from '../../core/tables/types';
import type { ImpQueries } from '../../platform/db/open-database';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';

interface AccessTableCore {
  readonly openTables: OpenTables<Rows['own']>;
  readonly transact: <T>(work: (trx: Trx) => Promise<T>) => Promise<T | Refused>;
  readonly readLegacyQueries: (trx: Trx) => ImpQueries;
  readonly listImps: (which: 'all', trx: Trx) => Promise<readonly ImpAttributes[]>;
  readonly dropGrants: (
    trx: Trx,
    impIds: readonly string[],
    names: readonly string[],
  ) => Promise<number>;
  readonly readSecretGeneration: (name: string, trx?: Trx) => Promise<string | undefined>;
}

export function openAccessTables(core: AccessTableCore) {
  return {
    tables: core.openTables<Rows>(GENERATED_TABLES),
    transact: core.transact,
    readLegacyQueries: core.readLegacyQueries,
    listImps: core.listImps,
    dropGrants: core.dropGrants,
    readSecretGeneration: core.readSecretGeneration,
  };
}
