import type { Json, Stop } from '@impz/daemon/host/core/types';

// What libs/durable knows of a step. Everything of today stays: parameters, undo records, restart
// rules, "resolve" and the write that commits with a step's start. The library never names an imp.
export type RestartRule = 'rerun' | 'fail' | 'unknown';

export type StepResolution = 'rerun' | 'succeeded' | 'fail';

export interface StepContext<Params> {
  readonly operationID: string;
  readonly targetID: string | null;

  // stored with the operation, and parsed again at each run
  readonly params: Params;
  readonly signal: Stop;

  // what "writeUndo" stored; null before
  readonly undoRecord: Json;

  // commits at once, before the effect that it lets the undo find
  readonly writeUndo: (record: Json) => Promise<void>;
}

interface StepBase<Context, Write> {
  // Its write commits with the start of the step, before "run". A guest that is about to run spends
  // its memory here.
  readonly start?: (context: Context) => Promise<Write | null>;

  // rerun: the step runs again after a kill. fail: the work is undone from it. unknown: "resolve"
  // finds out which.
  readonly onRestart: RestartRule;
  readonly resolve?: (context: Context) => Promise<StepResolution>;
}

export interface StepOutput<Write> {
  readonly result?: Json;

  // commits with the step's end
  readonly write: Write | null;
}

interface PlainStep<Context, Write> extends StepBase<Context, Write> {
  readonly kind?: never;
  readonly run: (context: Context) => Promise<StepOutput<Write>>;

  // starts with the step that was cut, so it is safe when its step never began
  readonly undo?: (context: Context) => Promise<Write | null>;
}

interface Done<Write> extends StepOutput<Write> {
  readonly kind: 'done';
}

// The step is settled and the work has failed. Its write commits, nothing is undone, and no later
// step runs.
interface FailedForGood<Write> {
  readonly kind: 'failed';
  readonly code: string;
  readonly why: string;
  readonly write: Write;
}

interface NotDone {
  readonly kind: 'unchanged' | 'unsettled';
  readonly why: string;
}

// A cancel is read in the transaction that starts it, and refused from then on. "unchanged" undoes
// the work. "unsettled" leaves it open, and the step runs again.
interface FinalStep<Context, Write> extends StepBase<Context, Write> {
  readonly kind: 'final';
  readonly run: (context: Context) => Promise<Done<Write> | FailedForGood<Write> | NotDone>;
  readonly undo?: never;
}

// The work has succeeded, whatever this one finds. One that throws runs again.
interface AfterStep<Context, Write> extends StepBase<Context, Write> {
  readonly kind: 'after';
  readonly run: (context: Context) => Promise<StepOutput<Write>>;
  readonly undo?: never;
}

export type OperationStep<Context, Write> =
  | PlainStep<Context, Write>
  | FinalStep<Context, Write>
  | AfterStep<Context, Write>;

// the steps by name, in the order in which they run
export type OperationSteps<Context, Write> = Readonly<
  Record<string, OperationStep<Context, Write>>
>;

export interface StoredSteps {
  readonly kind: string;
  readonly steps: readonly string[];
}

// Every step is stored when the operation starts. One more, one less or two that changed places make
// another list: going on would skip a step or run one twice.
export function decideRecovery(
  stored: StoredSteps,
  known: ReadonlyMap<string, readonly string[]>,
): 'go on' | 'park' {
  const steps = known.get(stored.kind);

  return steps !== undefined &&
    steps.length === stored.steps.length &&
    steps.every((step, at) => step === stored.steps[at])
    ? 'go on'
    : 'park';
}
