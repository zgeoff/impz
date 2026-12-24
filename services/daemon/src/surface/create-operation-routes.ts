import type { ImpAttributes } from '@impz/api';
import { readOperation, readOperationsOfKind, waitForChange } from '@impz/durable';
import type { Operation } from '@impz/durable';
import { isOneOf } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { CREATE_KIND } from '../imps/imps/create-operation';
import { RESTORE_KIND } from '../imps/imps/restore-kind';
import { readImpById } from '../platform/db/list-imps';
import type { ImpQueries } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildCredentialGoneError } from '../platform/errors/build-credential-gone-error';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { parseOperationPrincipal } from '../platform/principal/parse-operation-principal';
import { requireAllowed } from '../platform/principal/require-allowed';
import type { Principal } from '../platform/principal/types';
import { mergeSignals } from '../platform/process/merge-signals';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { isOperationVisible } from './is-operation-visible';
import { toApiOperation } from './to-api-operation';

// the work that a caller asks for by an operation; impd's own is hidden
const CALLER_KINDS = [CREATE_KIND, RESTORE_KIND] as const;
const LIST_LIMIT = 100;
const WAIT_MAX_MS = 60_000;

type OperationRouteDeps = Pick<RouterDeps, 'clock' | 'db' | 'imps' | 'now' | 'operations'>;

export function createOperationRoutes(os: RpcImplementer, deps: OperationRouteDeps) {
  // Returns the operation once the check passes, or as it is when the time is up
  const waitUntil = async (
    id: string,
    isChanged: (operation: Operation | null) => boolean,
    ends: AbortSignal | undefined,
  ): Promise<void> => {
    const timeout = new AbortController();

    const cancel = deps.clock.schedule(() => {
      timeout.abort();
    }, WAIT_MAX_MS);

    try {
      await waitForChange(deps.db.log.changes, {
        read: () => readOperation(deps.db, id),
        isChanged,
        signal: mergeSignals(ends, timeout.signal) ?? timeout.signal,
      });
    } finally {
      cancel();
    }
  };

  return {
    get: os.operations.get.handler(async (context) => {
      const seen = await readSeen(
        deps.db,
        context.context.principal,
        context.input.id,
        context.context.nowMs,
      );

      return toApiOperation(seen.operation);
    }),

    list: os.operations.list.handler(async (context) => {
      const listed = await Promise.all(
        CALLER_KINDS.map((kind) => readOperationsOfKind(deps.db, kind)),
      );

      const operations = listed
        .flat()
        .toSorted((first, second) => first.createdAt - second.createdAt);

      const records = await deps.imps.listImpRecords();

      const imps = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      return operations
        .toReversed()
        .filter((operation) =>
          isOperationVisible(
            context.context.principal,
            {
              imp: imps.get(operation.targetId ?? '') ?? null,
              startedBy: parseOperationPrincipal(operation.principal),
            },
            context.context.nowMs,
          ),
        )
        .slice(0, context.input?.limit ?? LIST_LIMIT)
        .map((operation) => toApiOperation(operation));
    }),

    wait: os.operations.wait.handler(async (context) => {
      const id = context.input.id;
      const revision = context.input.revision;

      await readSeen(deps.db, context.context.principal, id, context.context.nowMs);

      await waitUntil(
        id,
        (operation) =>
          operation === null ||
          !isOpen(operation) ||
          (revision !== undefined && operation.revision > revision),
        mergeSignals(context.signal, context.context.ends),
      );

      const live = await context.context.requireLive();
      const seen = await readSeen(deps.db, live.principal, id, live.nowMs);

      // the caller's access may have ended while the call waited or read
      if (context.context.ends?.aborted === true) {
        throw buildCredentialGoneError();
      }

      return toApiOperation(seen.operation);
    }),

    cancel: os.operations.cancel.handler(async (context) => {
      const id = context.input.id;

      const found = await readSeen(deps.db, context.context.principal, id, context.context.nowMs);

      context.context.auditDetail.imp = found.imp;

      await deps.operations.cancel(id, async (trx) => {
        const live = await context.context.requireLive(trx);
        const seen = await readSeen(trx, live.principal, id, live.nowMs);

        // an operation whose imp is gone has ended, or is ending
        if (seen.imp === null) {
          return false;
        }

        requireAllowed(live, 'manage', { on: 'imps', imps: [seen.imp], becomes: null });

        return true;
      });

      // The caller may see the operation, as the check found. A cancel that has removed the imp by
      // now hides it from a caller who did not start it.
      const operation = await readOperation(deps.db, id);

      invariant(operation !== null, `operation ${id} went as it was cancelled`);

      return toApiOperation(operation);
    }),
  };
}

interface SeenOperation {
  readonly operation: Operation;

  // null once the operation's imp is gone
  readonly imp: ImpAttributes | null;
}

// An operation that the caller may not see fails as one that does not exist. So does impd's own
// work, such as a boot, which no caller asked for.
async function readSeen(
  queries: ImpQueries,
  principal: Readonly<Principal>,
  id: string,
  nowMs: number,
): Promise<SeenOperation> {
  const operation = await readOperation(queries, id);

  if (operation === null || !isOneOf(operation.kind, CALLER_KINDS)) {
    throw buildNotFoundError('operation', id);
  }

  const record =
    operation.targetId === null ? undefined : await readImpById(queries, operation.targetId);

  const imp = record === undefined ? null : toImpAttributes(record);
  const startedBy = parseOperationPrincipal(operation.principal);

  if (!isOperationVisible(principal, { imp, startedBy }, nowMs)) {
    throw buildNotFoundError('operation', id);
  }

  return { operation, imp };
}

function isOpen(operation: Operation): boolean {
  return operation.state === 'queued' || operation.state === 'running';
}
