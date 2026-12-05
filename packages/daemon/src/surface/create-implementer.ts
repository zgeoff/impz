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
          { procedure, access, caller, input },
          {
            readImp,
            readSecretGeneration: deps.broker.readSecretGeneration,
            readImage: deps.images.readImage,
            hostId: deps.hostId,
            now: deps.now,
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

      // a call that failed records the imp it read, even a missing one, so a later imp that takes
      // the name is not recorded in its place; a call that succeeded may have created the imp
      const buildCall = (output: unknown, failed: boolean) => ({
        procedure,
        actor: caller,
        impName: findImpName(procedure, input, output),
        imp: toAuditedImp(before, isRead && failed),
        startedAt,
        detail: auditDetail.value,
      });

      const toApiError = (error: unknown) => toORPCError(toCallerError(error, caller));

      if (!isAuditedAccess(access)) {
        try {
          await requireAccess();
        } catch (error) {
          if (isRefusalAuditedAccess(access)) {
            deps.audit.record(buildCall(null, true), error);
          }

          throw toApiError(error);
        }

        try {
          const result = await options.next({ context: { auditDetail } });

          return withStreamErrors(result, toApiError);
        } catch (error) {
          throw toApiError(error);
        }
      }

      try {
        await requireAccess();

        const result = await options.next({ context: { auditDetail } });

        deps.audit.record(buildCall(result.output, false), null);

        return withStreamErrors(result, toApiError);
      } catch (error) {
        deps.audit.record(buildCall(null, true), error);
        throw toApiError(error);
      }
    });
}

function toAuditedImp(before: Readonly<ImpRecord> | undefined, missingIsKnown: boolean) {
  if (before === undefined) {
    return missingIsKnown ? null : undefined;
  }

  return { id: before.id, project: before.project };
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
