import type { Imp, PrincipalId } from '@impz/api';
import type { Left } from '../../core/definition/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export interface ForkRequest {
  readonly source: ImpTarget;
  readonly name: string;
  readonly checkpoint?: string | undefined;

  // copies the memory of a running source too, so the fork starts asleep and goes on from there
  readonly memory?: boolean | undefined;

  // the fork's project and labels; the source's when left out, and none for a null project
  readonly project?: string | null | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;

  // the caller, who owns the fork; none when impd itself forks
  readonly owner?: PrincipalId | null;

  // runs in the transaction that makes the fork, so the grants it copies commit with the fork
  readonly copyGrants?: (trx: ImpTransaction, source: ImpRecord, fork: ImpRecord) => Promise<void>;
}

export interface ForkedImp {
  readonly imp: Imp;
  readonly sourceId: string;
  readonly left: readonly Left[];
}
