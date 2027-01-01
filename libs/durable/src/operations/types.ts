import type { DurableTransaction } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { DurableLog } from '../types';
import type { ChangeSignal } from './create-change-signal';
import type { OperationDefinition } from './define-operation';
import type { OperationInput, QueueOutcome } from './queue-operation';
import type { Operation } from './read-operation';

export interface OperationRunnerDeps<TTrx extends DurableTransaction> {
  readonly withTransaction: <T>(run: (trx: TTrx) => Promise<T>) => Promise<T>;
  readonly definitions: readonly OperationDefinition<JsonValue, TTrx>[];
  readonly changes: ChangeSignal;
  readonly now: () => number;
  readonly ids: OperationIdSource;
  readonly pause: (delayMs: number) => Promise<void>;
  readonly log: DurableLog;

  // Aborted when the program begins to stop. A step that fails after that may have failed because
  // of the stop, so the runner neither records nor undoes it, and the next start resumes it.
  readonly stopping?: AbortSignal | undefined;
}

export interface OperationRunner<TTrx extends DurableTransaction> {
  readonly start: <TParams extends JsonValue>(
    definition: OperationDefinition<TParams, TTrx>,
    input: OperationInput<TParams>,
    check?: (trx: TTrx) => Promise<void>,
  ) => Promise<QueueOutcome>;
  readonly run: (id: string, guard?: OperationGuard) => Promise<void>;

  // Asks an open operation to stop. The check runs first in the transaction of the write, and false
  // leaves the operation as it is.
  readonly cancel: (
    id: string,
    check?: (trx: TTrx) => Promise<boolean>,
  ) => Promise<void | 'TOO_LATE'>;
  readonly readParked: (id: string) => { readonly why: string } | null;
  readonly listParked: () => readonly ParkedOperation[];

  // Whether the stop of the program left an operation on this target open. Nothing else may change
  // the target until the next start has resumed that operation.
  readonly isTargetCut: (targetId: string) => boolean;
  readonly failParked: (
    ids: readonly string[],
    write: (trx: TTrx, at: number) => Promise<void>,
  ) => Promise<void>;
  readonly recover: () => Promise<void>;
  readonly takeDeferred: (operation: Operation, blocker?: string) => void;
  readonly runDeferred: () => Promise<void>;

  // Ends every active run and returns once each has settled, leaving each operation's stored state
  // as it stands, so the next start's recovery resumes it. A stopped runner starts no run and
  // writes nothing.
  readonly stop: () => Promise<void>;
}

// Where a new operation gets its ID. An ID sorts by the time it was made, so the source takes that
// time.
export interface OperationIdSource {
  readonly next: (nowMs: number) => string;
}

export type OperationGuard = Pick<ParkedOperation, 'kind' | 'targetId' | 'params'>;

export interface ParkedOperation {
  readonly id: string;
  readonly targetId: string | null;
  readonly kind: string;
  readonly canRetry: boolean;
  readonly params: unknown;
  readonly isUnknown: boolean;
  readonly why: string;
  readonly step?: string | null;
  readonly undoing?: boolean;
  readonly waitingForChild?: boolean;
}
