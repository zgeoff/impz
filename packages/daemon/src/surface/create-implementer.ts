import { callerContract } from '@impz/api';
import { mapEventIterator } from '@orpc/client';
import { implement } from '@orpc/server';
import {
  findDeclaredAccess,
  isAuditedAccess,
  isRefusalAuditedAccess,
} from '../identity/auth/access-policy';
import { readChangedImps } from '../identity/auth/read-changed-imps';
import { toCallerError } from '../identity/auth/require-lease-holder';
import { findImpName } from '../platform/audit/api-audit';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildBuilderError } from '../platform/errors/build-not-found-error';
import type { Caller } from '../platform/principal/caller';
import { toPrincipal } from '../platform/principal/to-principal';
import type { RouterDeps } from './create-router';
import { requireCallAccess } from './require-call-access';
import { toORPCError } from './to-orpc-error';

export interface RpcContext {
  readonly caller: Caller;
  readonly ends: AbortSignal | null;
}

export interface AuditDetail {
  value: string | null;
}

export type RpcImplementer = ReturnType<typeof createImplementer>;

interface ImplementerDeps {
  readonly broker: Pick<RouterDeps['broker'], 'readSecretGeneration'>;
  readonly imps: Pick<RouterDeps['imps'], 'readImpRecord'>;
  readonly images: Pick<RouterDeps['images'], 'readImage'>;
  readonly audit: Pick<RouterDeps['audit'], 'record'>;
  readonly now: () => number;
  readonly hostId: string;
}

export function createImplementer(deps: ImplementerDeps) {
  return implement(callerContract)
    .$context<RpcContext>()
    .use(async (options, input) => {
      const procedure = options.path.join('.');
      const caller = options.context.caller;
      const principal = toPrincipal(caller, deps.hostId);

      // the check and the handler decide at this one instant, so a credential that expires
      // between them stays allowed for the whole call
      const nowMs = deps.now();
      const access = findDeclaredAccess(options.procedure['~orpc'].meta);

      // each imp is read once, for the access check, the builder refusal and the audit
      const reads = new Map<string, Promise<ImpRecord | undefined>>();

      const readImp = (name: string): Promise<ImpRecord | undefined> => {
        const read = reads.get(name) ?? deps.imps.readImpRecord(name);

        reads.set(name, read);

        return read;
      };

      const requireAccess = async (): Promise<void> => {
        await requireCallAccess(
          { procedure, access, principal, input },
          {
            readImp,
            readSecretGeneration: deps.broker.readSecretGeneration,
            readImage: deps.images.readImage,
            now: () => nowMs,
          },
        );

        for (const name of readChangedImps(procedure, access, input)) {
          const imp = await readImp(name);

          if (imp?.kind === 'builder') {
            throw buildBuilderError(name);
          }
        }
      };

      const auditDetail: AuditDetail = { value: null };
      const startedAt = deps.now();
      const inputName = findImpName(procedure, input, null);

      // read before the call, so a destroy still records the imp it removed
      const isRead = isAuditedAccess(access) && inputName !== null;
      const before = isRead ? await readImp(inputName) : undefined;

      // the audit never reads the name itself, so a later imp that takes the name of a missing one
      // is not recorded in its place; a call that succeeded may have created the imp, and records
      // it only when its output names that imp's ID
      const buildCall = (output: unknown, created: Readonly<ImpRecord> | null) => ({
        procedure,
        actor: caller,
        impName: findImpName(procedure, input, output),
        imp: toAuditedImp({ before, isRead, created }),
        startedAt,
        detail: auditDetail.value,
      });

      const readCreated = async (output: unknown): Promise<ImpRecord | null> => {
        if (before !== undefined) {
          return null;
        }

        const id = findStringField(output, 'id');
        const name = findImpName(procedure, input, output);

        if (id === null || name === null) {
          return null;
        }

        // a failed read leaves the call recorded against no imp, and the call stays a success
        const created = await deps.imps.readImpRecord(name).catch(() => null);

        return created?.id === id ? created : null;
      };

      const toApiError = (error: unknown) =>
        toORPCError(toCallerError(error, { caller, principal, nowMs }));

      if (!isAuditedAccess(access)) {
        try {
          await requireAccess();
        } catch (error) {
          if (isRefusalAuditedAccess(access)) {
            deps.audit.record(buildCall(null, null), error);
          }

          throw toApiError(error);
        }

        try {
          const result = await options.next({ context: { auditDetail, principal, nowMs } });

          return withStreamErrors(result, toApiError);
        } catch (error) {
          throw toApiError(error);
        }
      }

      try {
        await requireAccess();

        const result = await options.next({ context: { auditDetail, principal, nowMs } });
        const created = await readCreated(result.output);

        deps.audit.record(buildCall(result.output, created), null);

        return withStreamErrors(result, toApiError);
      } catch (error) {
        deps.audit.record(buildCall(null, null), error);
        throw toApiError(error);
      }
    });
}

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
