import { toTagged } from '@zgeoff/std';
import type { Caller, PartAccess } from '../api/types';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import type { ImpID } from '../core/tables/types';
import type { Check } from '../core/write-imp/ask';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { toMoveClaim } from '../platform/db/to-move-claim';
import { ImpdError } from '../platform/errors/impd-error';
import { toAuditedImp } from '../services/access/audit/api-audit';
import type { ApiAudit, AuditedImp } from '../services/access/audit/api-audit';
import { createCallerChecks } from '../services/access/create-caller-checks';
import type { PART_COLUMNS } from './generated-parts/part-columns';

export interface ClientCore extends Pick<
  Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>,
  'imps' | 'transact'
> {
  readonly db: ImpDatabase;
  readonly readCredential: PartAccess['readCredential'];
}

export interface ClientParts {
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly now: () => number;
}

interface SocketCall {
  readonly procedure: string;
  readonly caller: Caller;
  readonly reference: string;
  readonly imp: (AuditedImp & { readonly id: ImpID }) | null;
  readonly startedAtMs: number;
  readonly refusedWith: string | null;
}

// What a socket's own messages need, because no procedure names, checks and records their imp.
export function createClientAccess(core: ClientCore, parts: ClientParts) {
  return {
    readImp: async (ref: Parameters<typeof readImpByRef>[1]) => {
      const imp = await readImpByRef(core.db, ref);

      // The audit row names the imp that this finds, so a hidden one stays the caller's reference,
      // but for one that a move hides: the check of the open decides what its caller hears.
      return imp === undefined || (imp.claim?.isHidden === true && toMoveClaim(imp.claim) === null)
        ? null
        : { id: toTagged<ImpID>(imp.id), name: imp.name, project: imp.project };
    },
    checkStoredImp: (id: ImpID, by: Check) =>
      core.transact(async (trx) => {
        const imp = await core.imps.readImp(id, trx);

        return imp === null
          ? buildRefused('NOT_FOUND', 'The imp no longer exists.', { kind: 'imp', name: id })
          : by(trx, imp);
      }),
    access: {
      ...createCallerChecks({ readCredential: core.readCredential, now: parts.now }),
      recordCall: (call: SocketCall) => {
        const refusal =
          call.refusedWith === null ? null : new ImpdError(call.refusedWith, { message: '' });

        parts.audit.record(
          {
            procedure: call.procedure,
            actor: call.caller.principal,
            imp: toAuditedImp(call.reference, call.imp ?? undefined),
            startedAt: call.startedAtMs,
          },
          refusal,
        );
      },
    },
    nowMs: parts.now,
  };
}
