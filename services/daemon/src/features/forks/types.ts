import type { Imp, PrincipalId } from '@impz/api';
import type { Left } from '../../core/definition/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ServicePorts } from '../../platform/db/service-ports-schema';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';

export interface ForkRequest {
  readonly source: ImpTarget;
  readonly name: string;
  readonly checkpoint?: string | undefined;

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

export interface LiveForkDeps {
  readonly db: ImpDatabase;

  // Refuses while an address of a service changes, and keeps each as it is while the hold is open
  readonly holdServicePorts: ((id: string, hold: DisposableStack) => Promise<ServicePorts>) | null;
}
