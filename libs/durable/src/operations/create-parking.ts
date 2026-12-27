import invariant from 'tiny-invariant';
import type { DurableTransaction } from '../durable-tables';
import type { DurableLog } from '../types';
import type { ActiveRuns } from './create-active-runs';
import type { ChangeSignal } from './create-change-signal';
import { decideRecovery } from './decide-recovery';
import { readOperation } from './read-operation';
import type { Operation } from './read-operation';
import type { ParkedOperation } from './types';
import { writeOperationEnd } from './write-operation-end';

export function createParking(
  log: DurableLog,
  changes: ChangeSignal,
  definitions: ReadonlyMap<string, Parameters<typeof decideRecovery>[1]>,
) {
  const parked = new Map<string, Omit<ParkedOperation, 'id'>>();
  const waiting = new Map<string, string>();

  const park = (operation: Operation, why: string, canRetry = false): void => {
    parked.set(operation.id, {
      why,
      targetId: operation.targetId,
      isUnknown: !definitions.has(operation.kind),
      kind: operation.kind,
      canRetry,
      params: operation.params,
    });

    log.warning('operation {operationId} of kind {kind} on {targetId} at {step} parked: {why}', {
      operationId: operation.id,
      kind: operation.kind,
      targetId: operation.targetId ?? 'host',
      step: operation.currentStep ?? 'queued',
      why,
    });

    changes.notify();
  };

  const resume = (id: string): void => {
    waiting.delete(id);

    if (parked.delete(id)) {
      changes.notify();
    }
  };

  return {
    park,
    parkWaiting: (operation: Operation, blocker: string, isChild = true) => {
      waiting.set(operation.id, blocker);

      park(
        operation,
        `waiting for ${isChild ? 'child operation' : 'operation'} ${blocker}`,
        decideRecovery(operation, definitions.get(operation.kind)) === null,
      );
    },
    resume,
    writeFailures: async (
      trx: DurableTransaction,
      ids: readonly string[],
      at: number,
      runs: ActiveRuns,
    ) => {
      for (const id of ids) {
        const entry = parked.get(id);

        const operation = await readOperation(trx, id);

        invariant(
          entry !== undefined && runs.findRun(id) === undefined,
          'only idle parked work can be abandoned',
        );

        invariant(operation?.state === 'queued' || operation?.state === 'running');

        await writeOperationEnd(trx, {
          operation,
          from: operation.state,
          to: 'failed',
          error: { code: 'abandoned', message: entry.why },
          now: at,
        });
      }
    },
    listParked: () =>
      Array.from(parked, ([id, entry]) => {
        const blocker = waiting.get(id);

        return {
          id,
          ...entry,
          canRetry: entry.canRetry && (blocker === undefined || !parked.has(blocker)),
        };
      }),
    readParked: (id: string) => {
      const entry = parked.get(id);

      return entry === undefined ? null : { why: entry.why };
    },
  };
}
