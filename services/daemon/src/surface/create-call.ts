import { parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import { catchRefusal } from '../core/front/catch-refusal';
import { getOpenTrx } from '../core/front/create-transactions';
import { requireAllowed } from '../core/front/require-allowed';
import { toCoreImp } from '../core/front/to-core-imp';
import { toCoreImpID } from '../core/to-core-imp-id';
import type { Call } from '../core/types';
import { toCaller } from '../identity/auth/to-caller';
import type { ImpRecord } from '../platform/db/list-imps';
import { requireApprovedPlacement } from '../platform/db/require-approved-placement';
import { requireLiveCredential } from '../platform/db/require-live-credential';
import type { LiveGuard } from '../platform/db/types';
import { buildForbiddenError, buildNotFoundError } from '../platform/errors/build-not-found-error';
import { decide } from '../platform/principal/decide';
import { isImpVisible } from '../platform/principal/is-imp-visible';
import type { Principal } from '../platform/principal/types';
import { buildNamedAttributes } from './require-call-access';
import type { ResolvedImps } from './require-call-access';
import { requireResolvedImp } from './require-resolved-imp';

interface CallParts {
  readonly principal: Principal;

  // the instant of the access check
  readonly nowMs: number;
  readonly resolved: ResolvedImps;
  readonly requireLive: LiveGuard;
  readonly readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>;
  readonly now: () => number;
}

// One request, as a feature's route gets it.
export function createCall(parts: CallParts): Call {
  const principal = parts.principal;
  const nowMs = parts.nowMs;

  return {
    caller: toCaller(principal, nowMs),
    requireAllowed,
    requireAsk: (field, reference) => {
      const approved = requireResolvedImp(parts.resolved, field, reference);

      return {
        id: toCoreImpID(approved.id),
        by: (trx, imp) =>
          catchRefusal(async () => {
            await requireLiveCredential(getOpenTrx(trx).db, principal, parts.now());

            requireApprovedPlacement(imp, approved);

            return null;
          }),
      };
    },
    requireReachableImp: async (reference, scope) => {
      const ref = parseImpRef(reference);
      const record = ref === null ? undefined : await parts.readImp(ref);
      const attributes = buildNamedAttributes(reference, ref, record);

      if (!isImpVisible(principal, attributes, 'read', nowMs)) {
        throw buildNotFoundError('imp', reference);
      }

      const decision = decide({
        principal,
        scope,
        target: { on: 'imps', imps: [attributes], becomes: null },
        now: nowMs,
      });

      if (!decision.allowed) {
        throw buildForbiddenError(decision.message, decision.reason, decision.closest);
      }

      if (record === undefined) {
        throw buildNotFoundError('imp', reference);
      }

      return toCoreImp(record);
    },
    requireLive: async () => {
      await parts.requireLive();
    },
  };
}
