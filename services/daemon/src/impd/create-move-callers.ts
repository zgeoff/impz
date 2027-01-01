import type { ImpAttributes } from '@impz/api';
import type { openTableCore } from '../core/tables/open-table-core';
import type { Trx } from '../core/tables/types';
import type { Principal } from '../platform/caller/types';
import { formatOperationPrincipal } from '../platform/db/format-operation-principal';
import { readImpById } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { checkAccess } from '../services/access/check-access';

interface CallerCore extends Pick<Awaited<ReturnType<typeof openTableCore>>, 'readLegacyQueries'> {
  readonly db: ImpDatabase;
}

// Who may ask about a move, or give it up. A move hides its imp once another host owns it, so these
// read the imp whatever claim is on it.
export function createMoveCallers(core: CallerCore) {
  return {
    readImp: async (id: string): Promise<ImpAttributes | null> => {
      const imp = await readImpById(core.db, id);

      return imp === undefined ? null : toImpAttributes(imp);
    },

    probeManager: async (principal: Principal, impID: string, trx: Trx): Promise<boolean> => {
      const queries = core.readLegacyQueries(trx);
      const nowMs = core.db.log.now();

      const live = await requireLiveCredential(queries, principal, nowMs);

      const asked = { principal: live.principal, scope: 'manage', now: nowMs } as const;

      if (checkAccess({ ...asked, target: { on: 'host' } }).allowed) {
        return true;
      }

      const imp = await readImpById(queries, impID);

      return (
        imp !== undefined &&
        checkAccess({
          ...asked,
          target: { on: 'imps', imps: [toImpAttributes(imp)], becomes: null },
        }).allowed
      );
    },

    formatCaller: (principal: Principal): string | null =>
      principal.canOwn ? formatOperationPrincipal(principal.id) : null,
  };
}
