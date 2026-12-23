import type { ImpAttributes } from '@impz/api';
import { readOperation, readOperationsOfKind, waitForChange } from '@impz/durable';
import type { Operation } from '@impz/durable';
import { CREATE_KIND } from '../imps/imps/create-operation';
import { readImpById } from '../platform/db/list-imps';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { parseOperationPrincipal } from '../platform/principal/parse-operation-principal';
import { requireAllowed } from '../platform/principal/require-allowed';
import type { Principal } from '../platform/principal/types';
import { mergeSignals } from '../platform/process/merge-signals';
import type { RpcImplementer } from './create-implementer';
import type { RouterDeps } from './create-router';
import { isOperationVisible } from './is-operation-visible';
import { toApiOperation } from './to-api-operation';

const LIST_LIMIT = 100;
const WAIT_MAX_MS = 60_000;

type OperationRouteDeps = Pick<RouterDeps, 'clock' | 'db' | 'imps' | 'now' | 'operations'>;

interface SeenOperation {
  readonly operation: Operation;

  // null once the operation's imp is gone
  readonly imp: ImpAttributes | null;
}

export function createOperationRoutes(os: RpcImplementer, deps: OperationRouteDeps) {
  // An operation that the caller may not see fails as one that does not exist. So does impd's own
  // work, such as a boot, which no caller asked for.
  const readSeen = async (
    principal: Readonly<Principal>,
    id: string,
    nowMs: number,
  ): Promise<SeenOperation> => {
    const operation = await readOperation(deps.db, id);

    if (operation?.kind !== CREATE_KIND) {
      throw buildNotFoundError('operation', id);
    }

    const record =
      operation.targetId === null ? undefined : await readImpById(deps.db, operation.targetId);

    const imp = record === undefined ? null : toImpAttributes(record);
    const startedBy = parseOperationPrincipal(operation.principal);

    if (!isOperationVisible(principal, { imp, startedBy }, nowMs)) {
      throw buildNotFoundError('operation', id);
    }

    return { operation, imp };
  };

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
        context.context.principal,
        context.input.id,
        context.context.nowMs,
      );

      return toApiOperation(seen.operation);
    }),

    list: os.operations.list.handler(async (context) => {
      const operations = await readOperationsOfKind(deps.db, CREATE_KIND);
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

      await readSeen(context.context.principal, id, context.context.nowMs);

      await waitUntil(
        id,
        (operation) =>
          operation === null ||
          !isOpen(operation) ||
          (revision !== undefined && operation.revision !== revision),
        mergeSignals(context.signal, context.context.ends),
      );

      // the caller's access may have ended while the call waited
      const live = await context.context.requireLive();
      const seen = await readSeen(live.principal, id, live.nowMs);

      return toApiOperation(seen.operation);
    }),

    cancel: os.operations.cancel.handler(async (context) => {
      const id = context.input.id;

      const found = await readSeen(context.context.principal, id, context.context.nowMs);

      context.context.auditDetail.imp = found.imp;

      // An operation that is cancelled before it starts runs no undo, which would leave its imp
      // half made. Each one starts as soon as it is queued.
      await waitUntil(
        id,
        (operation) => operation?.state !== 'queued',
        mergeSignals(context.signal, context.context.ends),
      );

      const live = await context.context.requireLive();
      const seen = await readSeen(live.principal, id, live.nowMs);

      // an operation whose imp is gone has ended, or is ending
      if (seen.imp === null) {
        return toApiOperation(seen.operation);
      }

      requireAllowed(live, 'manage', { on: 'imps', imps: [seen.imp], becomes: null });

      await deps.operations.cancel(id);

      const cancelled = await readSeen(live.principal, id, live.nowMs);

      return toApiOperation(cancelled.operation);
    }),
  };
}

function isOpen(operation: Operation): boolean {
  return operation.state === 'queued' || operation.state === 'running';
}
