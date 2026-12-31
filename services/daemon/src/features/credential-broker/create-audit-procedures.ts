import type { Handlers, HostCall } from '../../api/types';
import type { LiveCredential } from '../../platform/db/types';
import { listAuditEntries, listRefusedRequests } from './audit/list-audit-entries';
import type { AuditQuery } from './audit/list-audit-entries';
import type { BrokerTables } from './audit/types';

export interface AuditProceduresDeps {
  readonly storage: Pick<BrokerTables, 'tables'>;

  // Throws when the caller may not read the imp that the name gives, or when there is none.
  readonly readAuditView: (
    sight: LiveCredential,
    name: string | undefined,
  ) => Promise<{
    readonly imp: { readonly id: string } | undefined;
    readonly isVisible: AuditQuery['isVisible'];
  }>;
}

interface AuditInput {
  readonly name?: string | undefined;
  readonly limit?: number | undefined;
}

const AUDIT_LIMIT = 100;

export function createAuditProcedures(
  deps: AuditProceduresDeps,
): Handlers<'credential-broker'>['audit'] {
  const readQuery = async (input: AuditInput, call: HostCall): Promise<AuditQuery> => {
    const current = await call.readCaller();

    const view = await deps.readAuditView(
      { principal: current.caller.principal, nowMs: current.nowMs },
      input.name,
    );

    return {
      impID: view.imp?.id ?? null,
      limit: input.limit ?? AUDIT_LIMIT,
      isVisible: view.isVisible,
    };
  };

  return {
    list: async (input, call) => {
      const query = await readQuery(input, call);

      return listAuditEntries(deps.storage, query);
    },
    refused: async (input, call) => {
      const query = await readQuery(input, call);

      return listRefusedRequests(deps.storage, query);
    },
  };
}
