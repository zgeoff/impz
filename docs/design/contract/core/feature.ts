import type { Rows } from '@impz/daemon/host/core/ask';
import type { Imp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Json, SlotLease, Stop } from '@impz/daemon/host/core/types';
import type { Guest, StopHow } from './held';
import type { StoredPart } from './part';

export interface StopNotice {
  // gone: the imp is being removed. A refusal is ignored, and the rows commit with the delete of the
  // imp's row, also for an imp that has no VM.
  readonly to: 'sleeping' | 'stopped' | 'gone';

  // restart: the imp boots again at once, so what holds while it is awake goes on. shutdown: impd is
  // stopping. Nobody may refuse either.
  readonly how: StopHow | 'restart' | 'shutdown';

  // the guest, while it still runs and answers
  readonly guest: Guest | null;
}

// The fixed points where a feature takes part in an imp's life. Each gets an imp and no hold, and has
// 10 s. A hook that throws counts as one that ran out of time.
export interface Hooks {
  // After the memory is granted, and before the guest can send a packet. Imps.findLease has its
  // addresses. Runs again after a kill. Out of time: the start is refused.
  readonly beforeStart?: (imp: Imp, signal: Stop) => Promise<Refused | null>;

  // The guest has its own identity, its network is open and the row says running. Out of time:
  // logged, and the imp stays awake.
  readonly afterStart?: (guest: Guest, signal: Stop) => Promise<void>;

  // A forced sleep or stop cannot finish without this feature's rows, even on recovery.
  readonly requiredStopRows?: 'forced';

  // Refuse, or give rows that commit with the new state. Its own work must be done on return, and do
  // no harm when another feature refuses.
  readonly beforeStop?: (
    imp: Imp,
    stop: StopNotice,
    signal: Stop,
  ) => Promise<Refused | Rows | null>;

  // The imp was removed, or a start replaced its lease. Never for a sleep or a stop. Out of time:
  // the slot stays taken, and the hook is asked again.
  readonly afterSlotFreed?: (lease: SlotLease, signal: Stop) => Promise<void>;
}

export interface Loop {
  readonly name: string;
  readonly everyMs: number;
  readonly run: () => Promise<void>;
}

export interface WorkContext {
  readonly params: Json;
  readonly operationID: string;

  // a cancel, or impd stops
  readonly signal: Stop;
}

export interface WorkStep {
  // what a start does with a step that a kill cut; "unknown" asks "resolve"
  readonly onRestart: 'rerun' | 'fail' | 'unknown';

  // a refusal ends the work as failed; the last step's result is the result of the work
  readonly run: (context: WorkContext) => Promise<{ readonly result: Json } | Refused>;
  readonly resolve?: (context: WorkContext) => Promise<'rerun' | 'succeeded' | 'fail'>;
  readonly undo?: (context: WorkContext) => Promise<void>;
}

// stored work of a feature, made with "defineOperation" of libs/durable
export interface OperationDefinition {
  readonly kind: string;

  // by name, in order
  readonly steps: Readonly<Record<string, WorkStep>>;
}

export interface Feature {
  // also the name of its folder, which holds its migrations
  readonly name: string;
  readonly part?: StoredPart;
  readonly hooks?: Hooks;

  // plain timers: nothing about them is stored
  readonly loops?: readonly Loop[];

  // goes on after afterImps
  readonly operations?: readonly OperationDefinition[];

  // Before any cut work goes on; after every imp matches its VM; and the last thing, which opens the
  // ways in and returns how to close them.
  readonly beforeImps?: () => Promise<void>;
  readonly afterImps?: () => Promise<void>;
  readonly open?: () => Promise<() => Promise<void>>;
}
