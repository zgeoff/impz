import { toSettledResult } from '@zgeoff/std';
import type { CredentialQueries } from '../../api/types';
import type { ApiAudit } from './audit/api-audit';
import { authenticate } from './auth/authenticate';
import { readEndSignal } from './auth/read-end-signal';
import { readLiveCredential } from './auth/read-live-credential';
import { isCallerLive } from './auth/revocations';
import type { Revocations } from './auth/revocations';
import type { CallerSources } from './auth/types';
import { buildCallerAccess } from './build-caller-access';
import { buildCheckedCall } from './build-checked-call';
import { buildCredentialGoneRefusal } from './build-credential-gone-refusal';
import { findDeclaredAccess } from './find-declared-access';
import { readCallAccess } from './read-call-access';
import { runAccessCall } from './run-access-call';
import type { Access, CallAccessReaders, CredentialReads } from './types';

interface AccessDeps extends CallAccessReaders, Pick<CredentialReads, 'readCredential'> {
  readonly db: CredentialQueries;
  readonly sources: Readonly<CallerSources>;
  readonly revocations: Pick<Revocations, 'readSignal' | 'isRevoked'>;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readErrorCode: (failure: unknown) => string | null;
}

export function createAccess(deps: AccessDeps): Access {
  const now = deps.sources.now;

  // this reads the clock again, so a credential that expired while the call waited is refused
  const readLive: Access['readLive'] = (principal) => readLiveCredential(deps.db, principal, now());

  return {
    findCaller: async (request) => {
      const answer = await authenticate(request, deps.sources);

      return answer.kind === 'principal' ? answer.principal : null;
    },
    readEnd: (principal) => readEndSignal(deps.revocations, principal),
    readLive,
    runCall: (call, run) => runAccessCall({ ...deps, readLive }, call, run),
    readCall: (call) =>
      readCallAccess(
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
            const live = await toSettledResult(request.readLive());

            if (!isCallerLive(deps.revocations, request.principal)) {
              return buildCredentialGoneRefusal();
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
  };
}
