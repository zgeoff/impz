import type { ImpRef } from '@impz/api';
import { toSettledResult } from '@zgeoff/std';
import type { LiveCredential } from '../../api/types';
import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { ApiAudit } from './audit/api-audit';
import { readAuditedImp } from './audit/read-audited-imp';
import {
  findDeclaredAccess,
  isAuditedAccess,
  isRefusalAuditedAccess,
} from './find-declared-access';
import { readAccessCheck } from './read-access-check';
import type {
  Access,
  AdmittedCall,
  AuditDetail,
  CallAccessReaders,
  CallAccessRequest,
  CheckedImp,
  DeclaredCall,
} from './types';

interface AccessCallDeps extends CallAccessReaders {
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly readLive: Access['readLive'];

  // null for an error that impd didn't throw as a refusal
  readonly readErrorCode: (failure: unknown) => string | null;
}

// Answers the refusal of a call that the caller may not make. What a call that ran threw, it throws
// on.
export async function runAccessCall<T>(
  deps: AccessCallDeps,
  declared: DeclaredCall & LiveCredential,
  run: (admitted: AdmittedCall) => Promise<T>,
): Promise<T | Refused> {
  const principal = declared.principal;
  const access = findDeclaredAccess(declared.meta);
  const call = { ...declared, access };

  // each imp is read once, for the access check and the audit
  const readers = { ...deps, readImp: createImpReader(deps.readImp) };
  const readLive = () => deps.readLive(principal);
  const auditDetail: AuditDetail = { value: null };
  const isAudited = isAuditedAccess(access);
  const auditsRefusals = isRefusalAuditedAccess(access);

  // read before the call, so a destroy still records the imp it removed
  const named =
    isAudited || auditsRefusals
      ? await readAuditedImp(call, readers.readImp)
      : { imp: null, failure: null };

  const record = (failure: unknown) => {
    deps.audit.record(
      {
        procedure: call.procedure,
        actor: principal,
        imp: auditDetail.imp ?? named.imp,
        startedAt: declared.nowMs,
        detail: auditDetail.value,
      },
      failure,
    );
  };

  // the read failed, so the call never ran; it still leaves its row, by the name it was given
  if (named.failure !== null) {
    record(named.failure.reason);
    throw named.failure.reason;
  }

  const read = await toSettledResult(readAdmission(readers, { ...call, readLive }));

  const isDeniedRecorded = isAudited || auditsRefusals;

  if (read.status === 'rejected') {
    if (isDeniedRecorded) {
      record(read.reason);
    }

    throw read.reason;
  }

  const admission = read.value;

  if (isRefused(admission)) {
    if (isDeniedRecorded) {
      record(admission);
    }

    return admission;
  }

  try {
    const result = await run({ ...admission, auditDetail, readLive });

    if (isAudited) {
      record(null);
    }

    return result;
  } catch (error) {
    // a call that audits only its refusals leaves a row when its credential went while it ran
    if (isAudited || (auditsRefusals && isCredentialRefusal(deps.readErrorCode(error)))) {
      record(error);
    }

    throw error;
  }
}

function createImpReader(readImp: CallAccessReaders['readImp']): CallAccessReaders['readImp'] {
  const reads = new Map<string, Promise<CheckedImp | null>>();

  return (ref: Readonly<ImpRef>) => {
    const key = ref.kind === 'id' ? ref.id : `${ref.project ?? ''}/${ref.name}`;
    const read = reads.get(key) ?? readImp(ref);

    reads.set(key, read);

    return read;
  };
}

async function readAdmission(
  readers: CallAccessReaders,
  call: CallAccessRequest & LiveCredential & Pick<AdmittedCall, 'readLive'>,
): Promise<(LiveCredential & Pick<AdmittedCall, 'imps'>) | Refused> {
  const check = await readAccessCheck(call, readers);

  if (isRefused(check)) {
    return check;
  }

  // the check and the handler decide at this one instant, so a credential that expires between
  // them stays allowed for the whole call
  const sight = { principal: call.principal, nowMs: call.nowMs };
  const initial = check(sight.principal, sight.nowMs);

  const live = await call.readLive();

  if (isRefused(live)) {
    return live;
  }

  // A refreshed token can change both permission to act and permission to see a refusal.
  const imps = live.principal === sight.principal ? initial : check(live.principal, live.nowMs);

  return isRefused(imps) ? imps : { ...live, imps };
}

function isCredentialRefusal(code: string | null): boolean {
  return code === 'UNAUTHORIZED' || code === 'FORBIDDEN';
}
