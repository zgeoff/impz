import type { Operation as ApiOperation, ImpAttributes } from '@impz/api';
import { readOpenOperations, readOperation, readOperationsOfKind } from '@impz/durable';
import type { Operation, OperationRunner } from '@impz/durable';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { toApiOperation } from '../api/to-api-operation';
import { toCreateAnswer } from '../api/to-create-answer';
import {
  CAPTURE_KIND,
  isBackupCapture,
  isCheckpointCapture,
  isHiddenCapture,
} from '../core/capture/read-open-captures';
import { toVisibleCreate } from '../core/create/to-visible-create';
import {
  CREATE_KIND,
  GROW_KIND,
  GROW_RECOVERY,
  RESTART_KIND,
  RESTART_RECOVERY,
  RESTORE_KIND,
} from '../core/events/constants';
import { parseOperationPrincipal } from '../core/events/parse-operation-principal';
import type { WorkState } from '../core/events/types';
import { withRefusal } from '../core/fits/with-refusal';
import { REMOVE_KIND, REMOVE_RECOVERY } from '../core/life/remove/read-open-removals';
import { pickRestoreReason } from '../core/life/restore/pick-restore-reason';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { Trx } from '../core/tables/types';
import type { HostCheck } from '../core/write-imp/ask';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { ImpdError } from '../platform/errors/impd-error';
import type { EventAndOperationDeps } from './create-parts';
import { toWorkedOperation } from './to-worked-operation';

type Works = EventAndOperationDeps['works'];

type Work = Awaited<ReturnType<Works['list']>>[number];

export interface WorkJournalCore extends Pick<
  Awaited<ReturnType<typeof openTableCore>>,
  'readLegacyQueries' | 'transact'
> {
  readonly db: ImpDatabase;
}

export interface WorkJournalSources {
  readonly listImpRecords: () => Promise<ImpRecord[]>;
  readonly operations: Pick<
    OperationRunner<ImpTransaction>,
    'cancel' | 'readParked' | 'listParked' | 'failParked'
  >;

  // the kinds of work that other features run for a caller, who may read and cancel it
  readonly askedKinds: readonly string[];

  // the kinds of work that starts and ends the VM of an imp, for a caller or for impd itself
  readonly lifeKinds: readonly string[];

  // The kinds of work on the host itself, which shows its result. Each has what to do once a restart
  // cut it, or null for a kind that goes on after one.
  readonly hostWork: ReadonlyMap<string, string | null>;

  // How the work stands that stored this operation first. It can go on after the operation, and end
  // otherwise. Null for work that impd didn't begin since its start.
  readonly readWork: (operationID: string) => WorkState | null;

  // resolves once that work has ended
  readonly waitForWork: (operationID: string) => Promise<void>;
}

const RECOVERIES = new Map([
  [REMOVE_KIND, REMOVE_RECOVERY],
  [GROW_KIND, GROW_RECOVERY],
  [RESTART_KIND, RESTART_RECOVERY],
]);

const CAPTURE_TOO_LATE = buildRefused(
  'TOO_LATE',
  'The capture has ended or its copy has finished.',
);

const RESTORE_TOO_LATE = buildRefused(
  'TOO_LATE',
  'The restore has ended or the disk swap has started.',
);

export function createWorkJournal(core: WorkJournalCore, sources: WorkJournalSources): Works {
  const db = core.db;
  const operations = sources.operations;
  const probeParked = (id: string): boolean => operations.readParked(id) !== null;

  // whether the work is parked because this impd doesn't know its kind, and names no imp
  const probeUnknown = (id: string): boolean =>
    operations
      .listParked()
      .some((entry) => entry.id === id && entry.targetId === null && entry.isUnknown);

  // Work that no caller asked for as such, a create that impd made for itself and a hidden capture
  // included. It shows only while it is parked, for a person to settle.
  const isInternalWork = (operation: Operation): boolean => {
    if (operation.kind === CREATE_KIND) {
      return !isAskedCreate(operation);
    }

    if (operation.kind === CAPTURE_KIND) {
      return isHiddenCapture(operation);
    }

    if (sources.lifeKinds.includes(operation.kind)) {
      return !isAskedLife(operation);
    }

    return (
      operation.kind !== RESTORE_KIND &&
      !sources.askedKinds.includes(operation.kind) &&
      !sources.hostWork.has(operation.kind)
    );
  };

  const showWork = (operation: Operation): ApiOperation => {
    const parked = operations.readParked(operation.id);
    const kind = pickPublicKind(operation.kind);

    if (kind === 'create') {
      // impd's own create has no caller to end for, and shows for its stuck clean-up
      const visible = isInternalWork(operation) ? operation : toVisibleCreate(operation);

      return toCreateAnswer({ operation, visible, parked });
    }

    if (kind === 'restore' && parked === null) {
      return toApiOperation(operation, null, kind);
    }

    if (kind === 'restore') {
      const details = operations.listParked().find((entry) => entry.id === operation.id);

      return toApiOperation(
        operation,
        { why: pickRestoreReason(details ?? { step: operation.currentStep }) },
        kind,
      );
    }

    const recovery = RECOVERIES.get(operation.kind);

    if (recovery !== undefined && parked !== null) {
      return toApiOperation(operation, { why: recovery }, kind);
    }

    const interruption = sources.hostWork.get(operation.kind);

    if (interruption !== undefined) {
      const reported = { ...operation, result: toApiReport(operation.result) };

      return toApiOperation(toHostOperation(reported, interruption), parked, 'host');
    }

    // A later call can resume a parked removal, which then ends after the work that stored it. A
    // growth succeeds once the disk has grown, and its work fails when the guest can't use the room.
    const hasOwnWork =
      operation.kind === GROW_KIND ||
      (sources.lifeKinds.includes(operation.kind) && operation.kind !== REMOVE_KIND);

    const work = hasOwnWork ? sources.readWork(operation.id) : null;

    return toApiOperation(toWorkedOperation(operation, work), parked, kind);
  };

  const readStanding = (operation: Operation, target: ImpAttributes | null): Work => {
    const isBackup = isBackupCapture(operation);
    const imp = isBackup ? null : target;

    return {
      id: operation.id,
      createdAtMs: operation.createdAt,
      revision: operation.revision,
      imp,
      startedBy: isBackup ? null : parseOperationPrincipal(operation.principal),
      isOpen: isOpen(operation),
      isParked: probeParked(operation.id),
      probeHostWork: () =>
        isBackup ||
        sources.hostWork.has(operation.kind) ||
        (operation.kind === RESTORE_KIND && imp === null) ||
        probeUnknown(operation.id),
      show: () => showWork(operation),
    };
  };

  const readQueries = (trx: Trx | undefined): ImpQueries =>
    trx === undefined ? db : core.readLegacyQueries(trx);

  const writeCancel = async (
    id: string,
    by: HostCheck,
  ): Promise<Refused | 'asked' | 'TOO_LATE'> => {
    const answer: { refused: Refused | null } = { refused: null };

    const asked = await operations.cancel(id, async (trx) => {
      answer.refused = await runCheck(trx, core, by);

      if (answer.refused !== null) {
        return false;
      }

      const operation = await readOperation(trx, id);

      invariant(operation !== null, `operation ${id} went as it was cancelled`);

      const imp = await readTarget(trx, operation);

      const move = pickCancelMove(operation, {
        hasImp: imp !== null,
        isLife: sources.lifeKinds.includes(operation.kind),
        isHost: sources.hostWork.has(operation.kind),
        isParked: probeParked(id),
      });

      if (isRefused(move)) {
        answer.refused = move;
      }

      return move === 'write';
    });

    return answer.refused ?? (asked === 'TOO_LATE' ? asked : 'asked');
  };

  // the parked work of a kind that this impd doesn't know, which no runner can end
  const writeFailure = (id: string, by: HostCheck): Promise<Refused | 'asked'> =>
    withRefusal<'asked'>(async () => {
      await operations.failParked([id], async (trx) => {
        const refused = await runCheck(trx, core, by);

        if (refused !== null) {
          throw new ImpdError(refused.code, { message: refused.message, data: refused.data });
        }
      });

      return 'asked';
    });

  return {
    changes: db.log.changes,

    read: async (id, trx) => {
      const queries = readQueries(trx);

      const operation = await readOperation(queries, id);

      if (operation === null || (isInternalWork(operation) && !probeParked(id))) {
        return null;
      }

      if (operation.parentId !== null) {
        const parent = await readOperation(queries, operation.parentId);

        if (parent?.kind === RESTORE_KIND || parent?.kind === RESTART_KIND) {
          return null;
        }
      }

      const target = await readTarget(queries, operation);

      return readStanding(operation, target);
    },

    list: async () => {
      const [creates, restores, captures, ofAskedKinds] = await Promise.all([
        readOperationsOfKind(db, CREATE_KIND),
        readOperationsOfKind(db, RESTORE_KIND),
        readOperationsOfKind(db, CAPTURE_KIND),
        Promise.all(
          [...sources.askedKinds, ...sources.lifeKinds, ...sources.hostWork.keys()].map((kind) =>
            readOperationsOfKind(db, kind),
          ),
        ),
      ]);

      const open = operations.listParked().length === 0 ? [] : await readOpenOperations(db);

      // a caller looks up how its checkpoint ended, and nobody asked for the copy of a backup
      const shownCaptures = captures.filter(
        (operation) => isOpen(operation) || isCheckpointCapture(operation),
      );

      const listed = [
        ...[...creates, ...restores, ...shownCaptures, ...ofAskedKinds.flat()].filter(
          (operation) => !isInternalWork(operation),
        ),
        ...pickChildless(open).filter(
          (operation) => isInternalWork(operation) && probeParked(operation.id),
        ),
      ];

      const records = await sources.listImpRecords();

      const imps = new Map(records.map((record) => [record.id, toImpAttributes(record)]));

      return listed.map((operation) =>
        readStanding(operation, imps.get(operation.targetId ?? '') ?? null),
      );
    },

    cancel: async (id, by) => {
      const answer = probeUnknown(id) ? await writeFailure(id, by) : await writeCancel(id, by);

      if (isRefused(answer)) {
        return answer;
      }

      const left = await readOperation(db, id);

      invariant(left !== null, `operation ${id} went as it was cancelled`);

      if (answer === 'TOO_LATE' && left.kind === CAPTURE_KIND) {
        return CAPTURE_TOO_LATE;
      }

      // no runner can end a parked restore, which answers as parked until its disk swap has started
      if (
        answer === 'TOO_LATE' &&
        left.kind === RESTORE_KIND &&
        !(probeParked(id) && isOpen(left) && !hasBegun(left, 'swap'))
      ) {
        return RESTORE_TOO_LATE;
      }

      return showWork(left);
    },

    waitForEnd: sources.waitForWork,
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

// impd before v9 stored the report of a backup with the name snapshotId
function toApiReport(result: Operation['result']): Operation['result'] {
  if (!isRecord(result) || !('snapshotId' in result)) {
    return result;
  }

  const { snapshotId, ...rest } = result;

  return { ...rest, snapshotID: snapshotId };
}

// in the words of its caller, with no text of an error that is for the log alone
function toHostOperation(operation: Operation, interruption: string | null): Operation {
  if (operation.state === 'cancelled') {
    return {
      ...operation,
      error: { code: 'CANCELLED', message: 'The operation was cancelled.' },
    };
  }

  if (operation.error?.code === 'interrupted' && interruption !== null) {
    return { ...operation, error: { code: 'INTERRUPTED', message: interruption } };
  }

  return toWorkedOperation(operation, null);
}

// whether the operation is open for its caller
function isOpen(operation: Operation): boolean {
  const state = isAskedCreate(operation) ? toVisibleCreate(operation).state : operation.state;

  return state === 'queued' || state === 'running';
}

// the feature's check, in the transaction that the runner writes the cancel in
function runCheck(
  trx: ImpTransaction,
  core: Pick<WorkJournalCore, 'transact'>,
  by: HostCheck,
): Promise<Refused | null> {
  return withImpSavepoint(trx, (joined) => core.transact(by, joined));
}

// null for an operation that names no imp, and for one whose imp is gone
async function readTarget(
  queries: ImpQueries,
  operation: Operation,
): Promise<ImpAttributes | null> {
  const record =
    operation.targetId === null ? undefined : await readImpById(queries, operation.targetId);

  return record === undefined ? null : toImpAttributes(record);
}

interface CancelFacts {
  readonly hasImp: boolean;
  readonly isLife: boolean;
  readonly isHost: boolean;
  readonly isParked: boolean;
}

const CREATE_TOO_LATE = buildRefused(
  'TOO_LATE',
  'The create has ended or its last step has started.',
);

const LIFE_TOO_LATE = buildRefused(
  'TOO_LATE',
  'A start, a sleep, a stop or a removal of an imp runs to its end.',
);

function pickCancelMove(operation: Operation, facts: CancelFacts): Refused | 'write' | 'leave' {
  const kind = operation.kind;

  if (kind === RESTORE_KIND && !facts.hasImp) {
    return RESTORE_TOO_LATE;
  }

  if (kind === CREATE_KIND && (!isOpen(operation) || hasBegun(operation, 'finish'))) {
    return CREATE_TOO_LATE;
  }

  if (!facts.hasImp && !facts.isHost && !isBackupCapture(operation)) {
    // an operation whose imp is gone is ending
    return 'leave';
  }

  if (
    kind === CAPTURE_KIND &&
    operation.steps.some((step) => step.name === 'stage' && step.state === 'succeeded')
  ) {
    return CAPTURE_TOO_LATE;
  }

  if (facts.isLife && !facts.isParked) {
    return LIFE_TOO_LATE;
  }

  // a parked removal stays, for the next remove to finish
  if (kind === REMOVE_KIND) {
    return 'leave';
  }

  return kind === RESTORE_KIND || !facts.isParked ? 'write' : 'leave';
}

function hasBegun(operation: Operation, name: string): boolean {
  return operation.steps.some((step) => step.name === name && step.state !== 'queued');
}

// without the work that a restart or a restore runs as a part of itself
function pickChildless(open: readonly Operation[]): Operation[] {
  const parents = new Set(
    open
      .filter((operation) => operation.kind === RESTART_KIND || operation.kind === RESTORE_KIND)
      .map((operation) => operation.id),
  );

  return open.filter(
    (operation) => operation.parentId === null || !parents.has(operation.parentId),
  );
}
