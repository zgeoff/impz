import type { Handlers, HostCall, LiveCredential } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { listAuditEntries } from './audit/list-audit-entries';
import { listRefusedRequests } from './audit/list-refused-requests';
import type { AuditQuery, BrokerTables } from './audit/types';

export interface AuditProceduresDeps {
  readonly storage: Pick<BrokerTables, 'tables'>;

  // Refuses when the caller may not read the imp that the name gives, or when there is none.
  readonly readAuditView: (
    sight: LiveCredential,
    name: string | undefined,
  ) => Promise<
    | {
        readonly imp: { readonly id: string } | null;
        readonly isVisible: AuditQuery['isVisible'];
      }
    | Refused
  >;
}

interface AuditInput {
  readonly name?: string | undefined;
  readonly limit?: number | undefined;
}

const AUDIT_LIMIT = 100;

export function createAuditProcedures(
  deps: AuditProceduresDeps,
): Handlers<'credential-broker'>['audit'] {
  const readQuery = async (input: AuditInput, call: HostCall): Promise<AuditQuery | Refused> => {
    const current = await call.readCaller();

    const view = await deps.readAuditView(
      { principal: current.caller.principal, nowMs: current.nowMs },
      input.name,
    );

    return isRefused(view)
      ? view
      : {
          impID: view.imp?.id ?? null,
          limit: input.limit ?? AUDIT_LIMIT,
          isVisible: view.isVisible,
        };
  };

  return {
    list: async (input, call) => {
      const query = await readQuery(input, call);

      return isRefused(query) ? query : listAuditEntries(deps.storage, query);
    },
    refused: async (input, call) => {
      const query = await readQuery(input, call);

      return isRefused(query) ? query : listRefusedRequests(deps.storage, query);
    },
  };
}
