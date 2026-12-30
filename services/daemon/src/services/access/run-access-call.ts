import type { ImpRef } from '@impz/api';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { LiveCredential, LiveGuard } from '../../platform/db/types';
import { ImpdError, isImpdError } from '../../platform/errors/impd-error';
import type { ApiAudit } from './audit/api-audit';
import { readAuditedImp } from './audit/read-audited-imp';
import { toMadeImp } from './audit/to-made-imp';
import { buildWriteTarget } from './build-write-target';
import {
  findDeclaredAccess,
  isAuditedAccess,
  isRefusalAuditedAccess,
} from './find-declared-access';
import { readAccessCheck } from './read-access-check';
import { requireMutableCallTargets } from './require-mutable-call-targets';
import type {
  Access,
  AdmittedCall,
  AuditDetail,
  CallAccessReaders,
  CallAccessRequest,
  DeclaredCall,
} from './types';

interface AccessCallDeps extends CallAccessReaders {
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly requireLive: Access['requireLive'];
}

export async function runAccessCall<T extends { readonly output: unknown }>(
  deps: AccessCallDeps,
  declared: DeclaredCall & LiveCredential,
  run: (admitted: AdmittedCall) => Promise<T>,
): Promise<T> {
  const principal = declared.principal;
  const access = findDeclaredAccess(declared.meta);
  const call = { ...declared, access };

  // each imp is read once, for the access check, the builder refusal and the audit
  const readers = { ...deps, readImp: createImpReader(deps.readImp) };
  const requireLive: LiveGuard = (queries) => deps.requireLive(principal, queries);
  const auditDetail: AuditDetail = { value: null };
  const isAudited = isAuditedAccess(access);
  const auditsRefusals = isRefusalAuditedAccess(access);

  // read before the call, so a destroy still records the imp it removed
  const named =
    isAudited || auditsRefusals
      ? await readAuditedImp(call, readers.readImp)
      : { imp: null, failure: null };

  const record = (failure: unknown, imp = named.imp) => {
    deps.audit.record(
      {
        procedure: call.procedure,
        actor: principal,
        imp: auditDetail.imp ?? imp,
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

  const admit = async (): Promise<AdmittedCall> => ({
    ...(await requireAdmission(readers, { ...call, requireLive })),
    auditDetail,
    requireLive,
    buildWriteTarget: (imp, reference) => {
      invariant(access !== null, 'A call that writes needs an access rule.');

      return buildWriteTarget({ principal, scope: access.scope, reference }, imp);
    },
  });

  if (isAudited) {
    try {
      const admitted = await admit();
      const result = await run(admitted);

      record(null, toMadeImp(call.procedure, named.imp, result.output));

      return result;
    } catch (error) {
      record(error);
      throw error;
    }
  }

  const admitted = await admit().catch((error: unknown) => {
    if (auditsRefusals) {
      record(error);
    }

    throw error;
  });

  try {
    return await run(admitted);
  } catch (error) {
    // a call that audits only its refusals leaves a row when its credential went while it ran
    if (auditsRefusals && (isImpdError(error, 'UNAUTHORIZED') || isImpdError(error, 'FORBIDDEN'))) {
      record(error);
    }

    throw error;
  }
}

function createImpReader(readImp: CallAccessReaders['readImp']): CallAccessReaders['readImp'] {
  const reads = new Map<string, Promise<ImpRecord | undefined>>();

  return (ref: Readonly<ImpRef>) => {
    const key = ref.kind === 'id' ? ref.id : `${ref.project ?? ''}/${ref.name}`;
    const read = reads.get(key) ?? readImp(ref);

    reads.set(key, read);

    return read;
  };
}

async function requireAdmission(
  readers: CallAccessReaders,
  call: CallAccessRequest & LiveCredential & { readonly requireLive: LiveGuard },
): Promise<LiveCredential & Pick<AdmittedCall, 'imps'>> {
  const check = await readAccessCheck(call, readers);

  // the check and the handler decide at this one instant, so a credential that expires between
  // them stays allowed for the whole call
  const sight = { principal: call.principal, nowMs: call.nowMs };
  const initial = check(sight.principal, sight.nowMs);
  const live = call.onClaimedImp === undefined ? sight : await call.requireLive();

  // A refreshed token can change both permission to act and permission to see a refusal.
  const imps = live.principal === sight.principal ? initial : check(live.principal, live.nowMs);

  if (imps instanceof ImpdError) {
    throw imps;
  }

  await requireMutableCallTargets(call, readers.readImp);

  return { ...live, imps };
}
