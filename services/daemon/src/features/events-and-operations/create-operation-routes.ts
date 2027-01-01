import type { ImpAttributes } from '@impz/api';
import {
  readOpenOperations,
  readOperation,
  readOperationsOfKind,
  waitForChange,
} from '@impz/durable';
import type { Operation } from '@impz/durable';
import invariant from 'tiny-invariant';
import { toApiOperation } from '../../api/to-api-operation';
import { toCreateAnswer } from '../../api/to-create-answer';
import type { Handlers, Principal } from '../../api/types';
import {
  CAPTURE_KIND,
  isBackupCapture,
  isHiddenCapture,
  readOpenCaptures,
} from '../../core/capture/read-open-captures';
import { toVisibleCreate } from '../../core/create/to-visible-create';
import {
  CREATE_KIND,
  GROW_KIND,
  GROW_RECOVERY,
  RESTART_KIND,
  RESTART_RECOVERY,
  RESTORE_KIND,
} from '../../core/events/constants';
import { parseOperationPrincipal } from '../../core/events/parse-operation-principal';
import { REMOVE_KIND, REMOVE_RECOVERY } from '../../core/life/remove/read-open-removals';
import { pickRestoreReason } from '../../core/life/restore/pick-restore-reason';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpQueries } from '../../platform/db/open-database';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildCredentialGoneError } from '../../services/access/build-credential-gone-error';
import { raceAbort } from './race-abort';
import { toWorkedOperation } from './to-worked-operation';
import type { OperationRouteDeps } from './types';

const LIST_LIMIT = 100;
const WAIT_MAX_MS = 60_000;

interface SeenOperation {
  readonly operation: Operation;

  // null once the operation's imp is gone
  readonly imp: ImpAttributes | null;
}

type OperationHandlers = Handlers<'events-and-operations'>['operations'];

type OperationCall = Pick<Parameters<OperationHandlers['wait']>[1], 'readCaller' | 'signal'>;

interface OperationRoutes extends Omit<OperationHandlers, 'get'> {
  readonly read: OperationHandlers['get'];
}

export function createOperationRoutes(deps: OperationRouteDeps): OperationRoutes {
  // Work that no caller asked for as such, a create that impd made for itself and a hidden capture
  // included. It shows only while it is parked, for a person to settle.
  const isInternalWork = (operation: Operation): boolean => {
    if (operation.kind === CREATE_KIND) {
      return !isAskedCreate(operation);
    }

    if (operation.kind === CAPTURE_KIND) {
      return isHiddenCapture(operation);
    }

    if (deps.lifeKinds.includes(operation.kind)) {
      return !isAskedLife(operation);
    }

    return operation.kind !== RESTORE_KIND && !deps.askedKinds.includes(operation.kind);
  };

  const readSeen = async (
    queries: ImpQueries,
    principal: Readonly<Principal>,
    id: string,
    nowMs: number,
  ): Promise<SeenOperation> => {
    const operation = await readOperation(queries, id);

    if (
      operation === null ||
      (isInternalWork(operation) && deps.operations.readParked(id) === null)
    ) {
      throw buildNotFoundError('operation', id);
    }

    if (operation.parentId !== null) {
      const parent = await readOperation(queries, operation.parentId);

      if (parent?.kind === RESTORE_KIND || parent?.kind === RESTART_KIND) {
        throw buildNotFoundError('operation', id);
      }
    }

    const isBackup = isBackupCapture(operation);

    const record =
      operation.targetId === null || isBackup
        ? undefined
        : await readImpById(queries, operation.targetId);

    const imp = record === undefined ? null : toImpAttributes(record);
    const startedBy = isBackup ? null : parseOperationPrincipal(operation.principal);

    if (!deps.access.isOperationVisible({ principal, nowMs }, { imp, startedBy })) {
      throw buildNotFoundError('operation', id);
    }

    return { operation, imp };
  };

  const readPublic = (operation: Operation) => {
    const parked = deps.operations.readParked(operation.id);
    const kind = pickPublicKind(operation.kind);

    if (kind === 'create') {
      // impd's own create has no caller to end for, and shows for its stuck clean-up
      const visible = isInternalWork(operation) ? operation : toVisibleCreate(operation);

      return toCreateAnswer({ operation, visible, parked });
    }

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

    if (deps.lifeKinds.includes(operation.kind)) {
      // a later call can resume a parked removal, which then ends after the work that stored it
      const work = operation.kind === REMOVE_KIND ? null : deps.readWork(operation.id);

      return toApiOperation(toWorkedOperation(operation, work), parked, kind);
    }

    return toApiOperation(operation, parked, kind);
  };

  const readLive = async (call: OperationCall, id: string): Promise<SeenOperation> => {
    const live = await call.readCaller();

    return readSeen(deps.db, live.caller.principal, id, live.nowMs);
  };

  // Returns the operation once the check passes, or as it is when the time is up
  const waitUntil = async (
    call: OperationCall,
    id: string,
    isChanged: (operation: Operation | null) => boolean,
  ): Promise<SeenOperation> => {
    const timeout = new AbortController();

    const cancel = deps.clock.schedule(() => {
      timeout.abort();
    }, WAIT_MAX_MS);

    const signal = AbortSignal.any([call.signal, timeout.signal]);

    try {
      await waitForChange(deps.db.log.changes, {
        read: () => readOperation(deps.db, id),
        isChanged,
        signal,
      });

      const seen = await readLive(call, id);

      if (isOpen(seen.operation)) {
        return seen;
      }

      // the work can go on after its first operation, and reads as running until it is over
      await raceAbort(() => deps.waitForWork(id), signal);

      return await readLive(call, id);
    } finally {
      cancel();
    }
  };

  return {
    read: async (input, call) => {
      const seen = await readLive(call, input.id);

      return readPublic(seen.operation);
    },

    list: async (input, call) => {
      const live = await call.readCaller();
      const creates = await readOperationsOfKind(deps.db, CREATE_KIND);
      const restores = await readOperationsOfKind(deps.db, RESTORE_KIND);
      const openCaptures = await readOpenCaptures(deps.db);

      const ofAskedKinds = await Promise.all(
        [...deps.askedKinds, ...deps.lifeKinds].map((kind) => readOperationsOfKind(deps.db, kind)),
      );

      const captures = openCaptures.filter((capture) => !isInternalWork(capture));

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
          isInternalWork(operation) &&
          deps.operations.readParked(operation.id) !== null,
      );

      const asked = creates.filter((operation) => !isInternalWork(operation));

      const operations = [
        ...asked,
        ...restores,
        ...captures,
        ...ofAskedKinds.flat().filter((operation) => !isInternalWork(operation)),
        ...others,
      ].toSorted(
        (left, right) =>
          Number(isOpen(right)) - Number(isOpen(left)) ||
          right.createdAt - left.createdAt ||
          right.id.localeCompare(left.id),
      );

      const records = await deps.imps.listImpRecords();

      const imps = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      return operations
        .filter((operation) => {
          const isBackup = isBackupCapture(operation);

          return deps.access.isOperationVisible(
            { principal: live.caller.principal, nowMs: live.nowMs },
            {
              imp: isBackup ? null : (imps.get(operation.targetId ?? '') ?? null),
              startedBy: isBackup ? null : parseOperationPrincipal(operation.principal),
            },
          );
        })
        .slice(0, input?.limit ?? LIST_LIMIT)
        .map((operation) => readPublic(operation));
    },

    wait: async (input, call) => {
      const id = input.id;
      const revision = input.revision;

      await readLive(call, id);

      const seen = await waitUntil(
        call,
        id,
        (operation) =>
          operation === null ||
          deps.operations.readParked(id) !== null ||
          !isOpen(operation) ||
          (revision !== undefined && operation.revision > revision),
      );

      // the caller's access may have ended while the call waited or read
      if (call.caller.ended.aborted) {
        throw buildCredentialGoneError();
      }

      return readPublic(seen.operation);
    },

    cancel: async (input, call) => {
      const id = input.id;

      const first = await call.readCaller();

      const principal = first.caller.principal;

      const found = await readSeen(deps.db, principal, id, first.nowMs);

      if (found.imp !== null) {
        call.recordImp(found.imp);
      }

      if (
        found.operation.targetId === null &&
        deps.operations.listParked().some((entry) => entry.id === id && entry.isUnknown)
      ) {
        await deps.operations.failParked([id], async (trx) => {
          const live = await deps.access.requireLive(principal, trx);

          deps.access.requireAllowed(live, 'manage', { on: 'host' });
        });
      } else {
        const answer = await deps.operations.cancel(id, async (trx) => {
          const live = await deps.access.requireLive(principal, trx);
          const seen = await readSeen(trx, live.principal, id, live.nowMs);

          if (isBackupCapture(seen.operation)) {
            deps.access.requireAllowed(live, 'manage', { on: 'host' });
          } else if (seen.imp !== null) {
            deps.access.requireAllowed(live, 'manage', {
              on: 'imps',
              imps: [seen.imp],
              becomes: null,
            });
          } else if (seen.operation.kind === RESTORE_KIND) {
            deps.access.requireAllowed(live, 'manage', { on: 'host' });
            throw buildTooLateError();
          }

          if (
            seen.operation.kind === CREATE_KIND &&
            (!isOpen(seen.operation) ||
              seen.operation.steps.some(
                (step) => step.name === 'finish' && step.state !== 'queued',
              ))
          ) {
            throw buildCreateTooLateError();
          }

          if (seen.imp === null && !isBackupCapture(seen.operation)) {
            // an operation whose imp is gone is ending
            return false;
          }

          if (
            seen.operation.kind === CAPTURE_KIND &&
            seen.operation.steps.some((step) => step.name === 'stage' && step.state === 'succeeded')
          ) {
            throw buildCaptureTooLateError();
          }

          if (
            deps.lifeKinds.includes(seen.operation.kind) &&
            deps.operations.readParked(id) === null
          ) {
            throw buildLifeTooLateError();
          }

          // a parked removal stays, for the next remove to finish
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
    },
  };
}

// false for a create that impd made for itself
function isAskedCreate(operation: Operation): boolean {
  return operation.kind === CREATE_KIND && parseOperationPrincipal(operation.principal) !== null;
}

// false for the life work that impd does for itself, or as a part of other work
function isAskedLife(operation: Operation): boolean {
  return operation.parentId === null && parseOperationPrincipal(operation.principal) !== null;
}

function pickPublicKind(kind: string): 'create' | 'restore' | 'other' {
  if (kind === CREATE_KIND) {
    return 'create';
  }

  return kind === RESTORE_KIND ? 'restore' : 'other';
}

// whether the operation is open for its caller
function isOpen(operation: Operation): boolean {
  const state = isAskedCreate(operation) ? toVisibleCreate(operation).state : operation.state;

  return state === 'queued' || state === 'running';
}

function buildTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'The restore has ended or the disk swap has started.',
  });
}

function buildCreateTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'The create has ended or its last step has started.',
  });
}

function buildCaptureTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'The capture has ended or its copy has finished.',
  });
}

function buildLifeTooLateError() {
  return new ImpdError('TOO_LATE', {
    message: 'A start, a sleep, a stop or a removal of an imp runs to its end.',
  });
}
