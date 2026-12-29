import type { ImpAttributes } from '@impz/api';
import {
  readOpenOperations,
  readOperation,
  readOperationsOfKind,
  waitForChange,
} from '@impz/durable';
import type { Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import {
  CREATE_KIND,
  GROW_KIND,
  GROW_RECOVERY,
  REMOVE_KIND,
  REMOVE_RECOVERY,
  RESTART_KIND,
  RESTART_RECOVERY,
  RESTORE_KIND,
  pickRestoreReason,
} from '../imps/imps/create-operation';
import { parseOperationPrincipal } from '../platform/caller/parse-operation-principal';
import type { Principal } from '../platform/caller/types';
import { readImpById } from '../platform/db/list-imps';
import type { ImpQueries } from '../platform/db/open-database';
import { CAPTURE_KIND, readOpenCaptures } from '../platform/db/read-open-captures';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { buildCredentialGoneError } from '../platform/errors/build-credential-gone-error';
import { buildNotFoundError } from '../platform/errors/build-not-found-error';
import { ImpdError } from '../platform/errors/impd-error';
import { mergeSignals } from '../platform/process/merge-signals';
import { requireAllowed } from '../services/access/principal/require-allowed';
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
  const readSeen = async (
    queries: ImpQueries,
    principal: Readonly<Principal>,
    id: string,
    nowMs: number,
  ): Promise<SeenOperation> => {
    const operation = await readOperation(queries, id);

    if (
      operation === null ||
      (pickPublicKind(operation.kind) === 'other' &&
        operation.kind !== CAPTURE_KIND &&
        deps.operations.readParked(id) === null)
    ) {
      throw buildNotFoundError('operation', id);
    }

    if (operation.parentId !== null) {
      const parent = await readOperation(queries, operation.parentId);

      if (parent?.kind === RESTORE_KIND || parent?.kind === RESTART_KIND) {
        throw buildNotFoundError('operation', id);
      }
    }

    const record =
      operation.targetId === null ? undefined : await readImpById(queries, operation.targetId);

    const imp = record === undefined ? null : toImpAttributes(record);
    const startedBy = parseOperationPrincipal(operation.principal);

    if (!isOperationVisible(principal, { imp, startedBy }, nowMs)) {
      throw buildNotFoundError('operation', id);
    }

    return { operation, imp };
  };

  const readPublic = (operation: Operation) => {
    const parked = deps.operations.readParked(operation.id);
    const kind = pickPublicKind(operation.kind);

    if (kind === 'restore' && parked !== null) {
      const details = deps.operations.listParked().find((entry) => entry.id === operation.id);

      return toApiOperation(
        operation,
        { why: pickRestoreReason(details ?? { step: operation.currentStep }) },
        kind,
      );
    }

    if (operation.kind === REMOVE_KIND && parked !== null) {
      return toApiOperation(operation, { why: REMOVE_RECOVERY }, kind);
    }

    if (operation.kind === GROW_KIND && parked !== null) {
      return toApiOperation(operation, { why: GROW_RECOVERY }, kind);
    }

    if (operation.kind === RESTART_KIND && parked !== null) {
      return toApiOperation(operation, { why: RESTART_RECOVERY }, kind);
    }

    return toApiOperation(operation, parked, kind);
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
        deps.db,
        context.context.principal,
        context.input.id,
        context.context.nowMs,
      );

      return readPublic(seen.operation);
    }),

    list: os.operations.list.handler(async (context) => {
      const creates = await readOperationsOfKind(deps.db, CREATE_KIND);
      const restores = await readOperationsOfKind(deps.db, RESTORE_KIND);
      const captures = await readOpenCaptures(deps.db);

      const open =
        deps.operations.listParked().length === 0 ? [] : await readOpenOperations(deps.db);

      const parents = new Set(
        open
          .filter((work) => work.kind === RESTART_KIND || work.kind === RESTORE_KIND)
          .map((work) => work.id),
      );

      const others = open.filter(
        (operation) =>
          (operation.parentId === null || !parents.has(operation.parentId)) &&
          pickPublicKind(operation.kind) === 'other' &&
          operation.kind !== CAPTURE_KIND &&
          deps.operations.readParked(operation.id) !== null,
      );

      const operations = [...creates, ...restores, ...captures, ...others].toSorted(
        (left, right) =>
          Number(isOpen(right)) - Number(isOpen(left)) ||
          right.createdAt - left.createdAt ||
          right.id.localeCompare(left.id),
      );

      const records = await deps.imps.listImpRecords();

      const imps = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      return operations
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
        .map((operation) => readPublic(operation));
    }),

    wait: os.operations.wait.handler(async (context) => {
      const id = context.input.id;
      const revision = context.input.revision;

      await readSeen(deps.db, context.context.principal, id, context.context.nowMs);

      await waitUntil(
        id,
        (operation) =>
          operation === null ||
          deps.operations.readParked(id) !== null ||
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

      return readPublic(seen.operation);
    }),

    cancel: os.operations.cancel.handler(async (context) => {
      const id = context.input.id;

      const found = await readSeen(deps.db, context.context.principal, id, context.context.nowMs);

      context.context.auditDetail.imp = found.imp;

      if (
        found.operation.targetId === null &&
        deps.operations.listParked().some((entry) => entry.id === id && entry.isUnknown)
      ) {
        await deps.operations.failParked([id], async (trx) => {
          const live = await context.context.requireLive(trx);

          requireAllowed(live, 'manage', { on: 'host' });
        });
      } else {
        const answer = await deps.operations.cancel(id, async (trx) => {
          const live = await context.context.requireLive(trx);
          const seen = await readSeen(trx, live.principal, id, live.nowMs);

          // an operation whose imp is gone has ended, or is ending
          if (seen.imp === null) {
            if (seen.operation.kind === RESTORE_KIND) {
              requireAllowed(live, 'manage', { on: 'host' });
              throw buildTooLateError();
            }

            return false;
          }

          requireAllowed(live, 'manage', { on: 'imps', imps: [seen.imp], becomes: null });

          if (
            seen.operation.kind === CAPTURE_KIND &&
            seen.operation.steps.some((step) => step.name === 'stage' && step.state === 'succeeded')
          ) {
            throw buildCaptureTooLateError();
          }

          if (seen.operation.kind === REMOVE_KIND) {
            return false;
          }

          return seen.operation.kind === RESTORE_KIND || deps.operations.readParked(id) === null;
        });

        if (answer === 'TOO_LATE' && found.operation.kind === RESTORE_KIND) {
          const current = await readOperation(deps.db, id);

          if (
            current !== null &&
            deps.operations.readParked(id) !== null &&
            isOpen(current) &&
            !current.steps.some((step) => step.name === 'swap' && step.state !== 'queued')
          ) {
            return readPublic(current);
          }

          throw buildTooLateError();
        }

        if (answer === 'TOO_LATE' && found.operation.kind === CAPTURE_KIND) {
          throw buildCaptureTooLateError();
        }
      }

      // The caller may see the operation, as the check found. A cancel that has removed the imp by
      // now hides it from a caller who did not start it.
      const operation = await readOperation(deps.db, id);

      invariant(operation !== null, `operation ${id} went as it was cancelled`);

      return readPublic(operation);
    }),
  };
}

function pickPublicKind(kind: string): 'create' | 'restore' | 'other' {
  if (kind === CREATE_KIND) {
    return 'create';
  }

  return kind === RESTORE_KIND ? 'restore' : 'other';
}

function isOpen(operation: Operation): boolean {
  return operation.state === 'queued' || operation.state === 'running';
}

function buildTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'The restore has ended or the disk swap has started.',
  });
}

function buildCaptureTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'The capture has ended or its copy has finished.',
  });
}
