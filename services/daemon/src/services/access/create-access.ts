import { toSettledResult } from '@zgeoff/std';
import type { PartAccess } from '../../api/types';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { buildCredentialGoneError } from '../../platform/errors/build-credential-gone-error';
import { findImpName, toAuditedImp } from './audit/api-audit';
import type { ApiAudit } from './audit/api-audit';
import { readAuditFilter } from './audit/read-audit-filter';
import { requireAuditImp } from './audit/require-audit-imp';
import { authenticate } from './auth/authenticate';
import { requireLiveCredential } from './auth/require-live-credential';
import { isCallerLive } from './auth/revocations';
import type { Revocations } from './auth/revocations';
import type { CallerSources } from './auth/types';
import { buildCallerAccess } from './build-caller-access';
import { buildCheckedCall } from './build-checked-call';
import { findDeclaredAccess } from './find-declared-access';
import { findForkAuthority } from './principal/find-fork-authority';
import { findGrantAuthority } from './principal/find-grant-authority';
import { isHostManager } from './principal/is-host-manager';
import { isImpVisible } from './principal/is-imp-visible';
import { isOperationVisible } from './principal/is-operation-visible';
import { readImpSight } from './principal/read-imp-sight';
import { requireAllowed } from './principal/require-allowed';
import { requireCallAccess } from './require-call-access';
import { requireNetworkScope } from './require-network-scope';
import { requireTemplateSource } from './require-template-source';
import { runAccessCall } from './run-access-call';
import { toCallerError } from './to-caller-error';
import type { Access, CallAccessReaders } from './types';

interface AccessDeps extends CallAccessReaders {
  readonly db: ImpQueries;
  readonly sources: Readonly<CallerSources>;
  readonly revocations: Pick<Revocations, 'readSignal' | 'isRevoked'>;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readCredential: PartAccess['readCredential'];
  readonly imps: {
    readonly readImpRecord: (name: string) => Promise<ImpRecord | undefined>;
    readonly listImpRecords: () => Promise<readonly ImpRecord[]>;
  };
}

export function createAccess(deps: AccessDeps): Access {
  const now = deps.sources.now;

  // this reads the clock again, so a credential that expired while the call waited is refused
  const requireLive: Access['requireLive'] = (principal, queries = deps.db) =>
    requireLiveCredential(queries, principal, now());

  return {
    findCaller: async (request, options) => {
      const answer = await authenticate(request, deps.sources, options);

      return answer.kind === 'principal' ? answer.principal : null;
    },
    readEnd: (principal) => {
      const signals = principal.revokedBy
        .map((id) => deps.revocations.readSignal(id))
        .filter((signal) => signal !== null);

      return signals.length === 0 ? null : AbortSignal.any(signals);
    },
    requireLive,
    runCall: (call, run) => runAccessCall({ ...deps, requireLive }, call, run),
    requireCall: (call) =>
      requireCallAccess(
        { ...call, access: findDeclaredAccess(call.meta) },
        { ...deps, now: () => call.nowMs },
      ),
    buildCall: (request, common) =>
      buildCheckedCall(
        {
          ...request,
          access: findDeclaredAccess(request.meta),
          readCredential: deps.readCredential,
          readLive: async () => {
            const live = await toSettledResult(request.requireLive());

            if (!isCallerLive(deps.revocations, request.principal)) {
              throw buildCredentialGoneError();
            }

            if (live.status === 'rejected') {
              throw live.reason;
            }

            return live.value;
          },
          now,
        },
        common,
      ),
    buildCaller: (caller) => ({ ...caller, access: buildCallerAccess(caller.principal) }),
    recordCall: (call, failure) => {
      deps.audit.record(
        {
          procedure: call.procedure,
          actor: call.principal,
          imp: toAuditedImp(findImpName(call.procedure, call.input), call.imps['imp']),
          startedAt: call.startedAt,
          detail: call.detail,
        },
        failure,
      );
    },
    toCallerError,
    isHostManager,
    isImpVisible,
    isOperationVisible,
    readImpSight: (sight) => readImpSight(deps.imps, sight.principal, sight.nowMs),
    readAuditView: async (sight, name) => {
      const imp = await requireAuditImp(deps.imps, sight, name, true);
      const isVisible = await readAuditFilter(deps, sight, name);

      return { imp, isVisible };
    },
    requireAllowed,
    requireNetworkScope,
    requireTemplateSource,
    findForkAuthority,
    findGrantAuthority,
  };
}
