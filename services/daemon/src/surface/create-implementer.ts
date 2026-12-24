import { callerContract, formatImpRef, parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import { wrapAsyncIteratorPreservingEventMeta } from '@orpc/client';
import { implement } from '@orpc/server';
import { toSettledResult } from '@zgeoff/std';
import { toCallerError } from '../identity/auth/to-caller-error';
import { findImpName, toAuditedImp } from '../platform/audit/api-audit';
import type { AuditedImp } from '../platform/audit/api-audit';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpQueries } from '../platform/db/open-database';
import { requireLiveCredential } from '../platform/db/require-live-credential';
import type { LiveGuard } from '../platform/db/types';
import { buildBuilderError } from '../platform/errors/build-not-found-error';
import { isImpdError } from '../platform/errors/impd-error';
import type { Principal } from '../platform/principal/types';
import { createCall } from './create-call';
import type { RouterDeps } from './create-router';
import { findDeclaredAccess, isAuditedAccess, isRefusalAuditedAccess } from './procedure-access';
import { readChangedImps } from './read-changed-imps';
import { requireCallAccess } from './require-call-access';
import type { ResolvedImps } from './require-call-access';
import { toInternalError } from './to-internal-error';
import { toORPCError } from './to-orpc-error';

export interface RpcContext {
  readonly principal: Principal;
  readonly ends: AbortSignal | null;
}

export interface AuditDetail {
  value: string | null;

  // the imp a call made or reached, when its input names none
  imp?: AuditedImp | null;
}

export type RpcImplementer = ReturnType<typeof createImplementer>;

interface ImplementerDeps {
  readonly db: ImpQueries;
  readonly broker: Pick<RouterDeps['broker'], 'readSecretGeneration'>;
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecordByRef'>;
  readonly images: Pick<RouterDeps['images'], 'readImage'>;
  readonly audit: Pick<RouterDeps['audit'], 'record'>;
  readonly now: () => number;
}

export function createImplementer(deps: ImplementerDeps) {
  return implement(callerContract)
    .$context<RpcContext>()
    .use(async (options, input) => {
      const procedure = options.path.join('.');
      const principal = options.context.principal;

      // the check and the handler decide at this one instant, so a credential that expires
      // between them stays allowed for the whole call
      const nowMs = deps.now();
      const access = findDeclaredAccess(options.procedure['~orpc'].meta);

      // each imp is read once, for the access check, the builder refusal and the audit
      const reads = new Map<string, Promise<ImpRecord | undefined>>();

      const readImp = (ref: Readonly<ImpRef>): Promise<ImpRecord | undefined> => {
        const key = ref.kind === 'id' ? ref.id : `${ref.project ?? ''}/${ref.name}`;
        const read = reads.get(key) ?? deps.imps.readImpRecordByRef(ref);

        reads.set(key, read);

        return read;
      };

      const requireAccess = async (): Promise<ResolvedImps> => {
        const resolved = await requireCallAccess(
          { procedure, access, principal, input },
          {
            readImp,
            readSecretGeneration: deps.broker.readSecretGeneration,
            readImage: deps.images.readImage,
            now: () => nowMs,
          },
        );

        for (const text of readChangedImps(procedure, access, input)) {
          const ref = parseImpRef(text);
          const imp = ref === null ? undefined : await readImp(ref);

          if (imp?.kind === 'builder') {
            throw buildBuilderError(formatImpRef(imp));
          }
        }

        return resolved;
      };

      // A handler runs this at its write, or hands it to the service that writes, which runs it
      // first in its transaction. `nowMs` is the access check's instant: this reads the clock
      // again, so a credential that expired while the call waited is refused.
      const requireLive: LiveGuard = (queries = deps.db) =>
        requireLiveCredential(queries, principal, deps.now());

      const auditDetail: AuditDetail = { value: null };

      const createContext = (resolved: ResolvedImps) => ({
        auditDetail,
        principal,
        nowMs,
        imps: resolved,
        requireLive,
        call: createCall({
          principal,
          nowMs,
          resolved,
          requireLive,
          readImp: deps.imps.readImpRecordByRef,
          now: deps.now,
        }),
      });

      const startedAt = deps.now();

      // read before the call, so a destroy still records the imp it removed
      const audited = isAuditedAccess(access) || isRefusalAuditedAccess(access);

      const read = audited
        ? await toSettledResult(readAuditedImp(procedure, input, readImp))
        : null;

      const imp =
        read?.status === 'rejected' ? unresolvedImp(procedure, input) : (read?.value ?? null);

      const buildCall = (touched: Readonly<AuditedImp> | null) => ({
        procedure,
        actor: principal,
        imp: auditDetail.imp ?? touched,
        startedAt,
        detail: auditDetail.value,
      });

      const toApiError = (error: unknown) =>
        toORPCError(toCallerError(error, { principal, nowMs }));

      // the read failed, so the call never ran; it still leaves its row, by the name it was given
      if (read?.status === 'rejected') {
        deps.audit.record(buildCall(imp), read.reason);
        throw toApiError(read.reason);
      }

      if (!isAuditedAccess(access)) {
        const resolved = await requireAccess().catch((error: unknown) => {
          if (isRefusalAuditedAccess(access)) {
            deps.audit.record(buildCall(imp), error);
          }

          throw toApiError(error);
        });

        try {
          const result = await options.next({ context: createContext(resolved) });

          return withStreamErrors(result, toApiError);
        } catch (error) {
          // a call that audits only its refusals leaves a row when its credential went while it ran
          if (
            isRefusalAuditedAccess(access) &&
            (isImpdError(error, 'UNAUTHORIZED') || isImpdError(error, 'FORBIDDEN'))
          ) {
            deps.audit.record(buildCall(imp), error);
          }

          throw toApiError(error);
        }
      }

      try {
        const resolved = await requireAccess();
        const result = await options.next({ context: createContext(resolved) });

        deps.audit.record(buildCall(toMadeImp(procedure, imp, result.output)), null);

        return withStreamErrors(result, toApiError);
      } catch (error) {
        deps.audit.record(buildCall(imp), error);
        throw toApiError(error);
      }
    });
}

// a procedure that makes an imp names a new one, which no existing imp is read for
const NEW_NAME_PROCEDURES: ReadonlySet<string> = new Set(['imps.create', 'imps.fork']);

// The imp a call names, read before it runs. A new name is never read: it names the imp the call
// makes, in its source's project for a fork.
async function readAuditedImp(
  procedure: string,
  input: unknown,
  readImp: (ref: Readonly<ImpRef>) => Promise<ImpRecord | undefined>,
): Promise<AuditedImp | null> {
  const text = findImpName(procedure, input);

  if (!NEW_NAME_PROCEDURES.has(procedure)) {
    const ref = text === null ? null : parseImpRef(text);
    const record = ref === null ? undefined : await readImp(ref);

    return toAuditedImp(text, record);
  }

  const sourceText = procedure === 'imps.fork' ? findStringField(input, 'source') : null;
  const sourceRef = sourceText === null ? null : parseImpRef(sourceText);
  const source = sourceRef === null ? undefined : await readImp(sourceRef);

  return toNewAuditedImp(text, sourceText, source, findStringField(input, 'project'));
}

function findStringField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }

  const field: unknown = Reflect.get(value, key);

  return typeof field === 'string' ? field : null;
}

// The imp a create or a fork makes, which has no ID yet, in the project the input names. A fork
// that names none lands in its source's project, so one whose source no read found by ID records
// no imp rather than the new name with no project.
function toNewAuditedImp(
  text: string | null,
  sourceText: string | null,
  source: Readonly<ImpRecord> | undefined,
  project: string | null,
): AuditedImp | null {
  if (text === null) {
    return null;
  }

  if (sourceText === null) {
    return { id: null, project, name: text };
  }

  const placed = toAuditedImp(sourceText, source);

  return placed === null ? null : { id: null, project: project ?? placed.project, name: text };
}

// The imp a call names when reading it failed: the names the call spelled, with no ID.
function unresolvedImp(procedure: string, input: unknown): AuditedImp | null {
  const text = findImpName(procedure, input);

  if (!NEW_NAME_PROCEDURES.has(procedure)) {
    return toAuditedImp(text, undefined);
  }

  const sourceText = procedure === 'imps.fork' ? findStringField(input, 'source') : null;

  return toNewAuditedImp(text, sourceText, undefined, findStringField(input, 'project'));
}

// a stream's error comes after the procedure returned, outside the catch above
function withStreamErrors<T extends { readonly output: unknown }>(
  result: T,
  toApiError: (error: unknown) => unknown,
): T {
  if (!isAsyncIterator(result.output)) {
    return result;
  }

  const output = wrapAsyncIteratorPreservingEventMeta(result.output, {
    mapError: (failure) => toInternalError(toApiError(failure)),
  });

  return { ...result, output };
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

// The imp a fork made takes its ID, name and project from the call's own result; any other call
// keeps the imp it named.
function toMadeImp(
  procedure: string,
  named: Readonly<AuditedImp> | null,
  output: unknown,
): AuditedImp | null {
  if (procedure !== 'imps.fork') {
    return named;
  }

  const id = findStringField(output, 'id');
  const name = findStringField(output, 'name');

  return id === null || name === null
    ? named
    : { id, project: findStringField(output, 'project'), name };
}
