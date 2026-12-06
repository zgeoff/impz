import { callerContract, parseImpRef } from '@impz/api';
import type { ImpRef } from '@impz/api';
import { mapEventIterator } from '@orpc/client';
import { implement } from '@orpc/server';
import { toCallerError } from '../identity/auth/require-lease-holder';
import { buildAuditedImpName, findImpName } from '../platform/audit/api-audit';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildBuilderError } from '../platform/errors/build-not-found-error';
import type { Principal } from '../platform/principal/types';
import type { RouterDeps } from './create-router';
import { findDeclaredAccess, isAuditedAccess, isRefusalAuditedAccess } from './procedure-access';
import { readChangedImps } from './read-changed-imps';
import { requireCallAccess } from './require-call-access';
import type { ResolvedImps } from './require-call-access';
import { toORPCError } from './to-orpc-error';

export interface RpcContext {
  readonly principal: Principal;
  readonly ends: AbortSignal | null;
}

export interface AuditDetail {
  value: string | null;
}

export type RpcImplementer = ReturnType<typeof createImplementer>;

interface ImplementerDeps {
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
            throw buildBuilderError(imp.name);
          }
        }

        return resolved;
      };

      const auditDetail: AuditDetail = { value: null };
      const startedAt = deps.now();
      const inputName = findImpName(procedure, input, null);

      // read before the call, so a destroy still records the imp it removed
      // a procedure that makes an imp names a new one, which may land in a project the name alone
      // does not say, so no existing imp is read for it
      const isRead =
        isAuditedAccess(access) && inputName !== null && !NEW_NAME_PROCEDURES.has(procedure);

      const inputRef = inputName === null ? null : parseImpRef(inputName);
      const before = isRead && inputRef !== null ? await readImp(inputRef) : undefined;

      // the audit never reads the name itself, so a later imp that takes the name of a missing one
      // is not recorded in its place; a call that succeeded may have created the imp, and records
      // it only when its output names that imp's ID
      const buildCall = (output: unknown, created: Readonly<ImpRecord> | null) => ({
        procedure,
        actor: principal,
        impName: buildAuditedImpName(findImpName(procedure, input, output), before ?? created),
        imp: toAuditedImp({ before, isRead: isRead && inputRef !== null, created }),
        startedAt,
        detail: auditDetail.value,
      });

      const readCreated = async (output: unknown): Promise<ImpRecord | null> => {
        if (before !== undefined) {
          return null;
        }

        const id = findStringField(output, 'id');

        if (id === null || findImpName(procedure, input, output) === null) {
          return null;
        }

        // a failed read leaves the call recorded against no imp, and the call stays a success
        const created = await deps.imps.readImpRecordByRef({ kind: 'id', id }).catch(() => null);

        return created ?? null;
      };

      const toApiError = (error: unknown) =>
        toORPCError(toCallerError(error, { principal, nowMs }));

      if (!isAuditedAccess(access)) {
        const resolved = await requireAccess().catch((error: unknown) => {
          if (isRefusalAuditedAccess(access)) {
            deps.audit.record(buildCall(null, null), error);
          }

          throw toApiError(error);
        });

        try {
          const result = await options.next({
            context: { auditDetail, principal, nowMs, imps: resolved },
          });

          return withStreamErrors(result, toApiError);
        } catch (error) {
          throw toApiError(error);
        }
      }

      try {
        const resolved = await requireAccess();

        const result = await options.next({
          context: { auditDetail, principal, nowMs, imps: resolved },
        });

        const created = await readCreated(result.output);

        deps.audit.record(buildCall(result.output, created), null);

        return withStreamErrors(result, toApiError);
      } catch (error) {
        deps.audit.record(buildCall(null, null), error);
        throw toApiError(error);
      }
    });
}

const NEW_NAME_PROCEDURES: ReadonlySet<string> = new Set(['imps.create', 'imps.fork']);

interface AuditedLookup {
  readonly before: Readonly<ImpRecord> | undefined;
  readonly isRead: boolean;
  readonly created: Readonly<ImpRecord> | null;
}

function toAuditedImp(lookup: AuditedLookup) {
  const imp = lookup.before ?? lookup.created;

  if (imp !== null && imp !== undefined) {
    return { id: imp.id, project: imp.project };
  }

  return lookup.isRead ? null : undefined;
}

function findStringField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }

  const field: unknown = Reflect.get(value, key);

  return typeof field === 'string' ? field : null;
}

// a stream's error comes after the procedure returned, outside the catch above
function withStreamErrors<T extends { readonly output: unknown }>(
  result: T,
  toApiError: (error: unknown) => unknown,
): T {
  if (!isAsyncIterator(result.output)) {
    return result;
  }

  const output = mapEventIterator(result.output, {
    value: (value) => Promise.resolve(value),
    error: (failure) => Promise.resolve(toApiError(failure)),
  });

  return { ...result, output };
}

function isAsyncIterator(value: unknown): value is AsyncIterator<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}
