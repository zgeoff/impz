import invariant from 'tiny-invariant';
import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';
import { StepUnchangedError } from './step-unchanged-error';

export type RestartRule = 'rerun' | 'fail' | 'unknown';

export interface StepContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;
  readonly signal: AbortSignal;
  readonly undoRecord: unknown;
  readonly writeUndo: (record: JsonValue) => Promise<void>;
}

export interface StartContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;
}

export interface UndoContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;

  // aborted when the operation is cancelled, which may be before its undo starts
  readonly signal: AbortSignal;
  readonly undoRecord: unknown;
}

export interface ResolveContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;
  readonly undoRecord: unknown;
}

export type StepResolution = 'rerun' | 'succeeded' | 'fail';

export interface StepOutput<TTrx> {
  readonly result?: JsonValue;
  readonly write?: (trx: TTrx) => Promise<void>;
}

interface StepBase<TParams, TTrx> {
  readonly isFinal?: false;
  readonly start?: (
    ctx: StartContext<TParams>,
  ) => Promise<((trx: TTrx) => Promise<void>) | undefined>;
  readonly run: (ctx: StepContext<TParams>) => Promise<StepOutput<TTrx> | undefined>;
  readonly undo?: (ctx: UndoContext<TParams>) => Promise<void>;
}

interface KnownRestartStep<TParams, TTrx> extends StepBase<TParams, TTrx> {
  readonly onRestart: 'rerun' | 'fail';
  readonly resolve?: never;
}

interface UnknownRestartStep<TParams, TTrx> extends StepBase<TParams, TTrx> {
  readonly onRestart: 'unknown';
  readonly resolve?: (ctx: ResolveContext<TParams>) => Promise<StepResolution>;
}

// What a final step found once it ran. `done` commits it, and nothing undoes the operation from then
// on. `unchanged` says that its effect never happened, so the operation fails and undoes the steps
// before it. `unsettled` leaves the operation open, and the step runs again.
export type FinalStepOutput<TTrx> =
  | (StepOutput<TTrx> & { readonly kind: 'done' })
  | { readonly kind: 'unchanged' | 'unsettled'; readonly why: string };

// The step that an undo never crosses. A cancel is read in the transaction that starts it, and is
// refused from then on. The step runs again after a throw or a restart, so its effect is idempotent.
export interface FinalStepDefinition<TParams, TTrx> {
  readonly isFinal: true;
  readonly onRestart: 'rerun';
  readonly run: (ctx: StepContext<TParams>) => Promise<FinalStepOutput<TTrx>>;
  readonly start?: never;
  readonly undo?: never;
  readonly resolve?: never;
}

export type StepDefinition<TParams, TTrx> =
  | KnownRestartStep<TParams, TTrx>
  | UnknownRestartStep<TParams, TTrx>;

export interface RunnableStep<TTrx> {
  readonly name: string;
  readonly isFinal: boolean;
  readonly onRestart: RestartRule;
  readonly start:
    | ((ctx: StartContext<unknown>) => Promise<((trx: TTrx) => Promise<void>) | undefined>)
    | null;
  readonly run: (ctx: StepContext<unknown>) => Promise<StepOutput<TTrx> | undefined>;
  readonly undo: ((ctx: UndoContext<unknown>) => Promise<void>) | null;
  readonly resolve: ((ctx: ResolveContext<unknown>) => Promise<StepResolution>) | null;
}

export interface OperationDefinition<TParams extends JsonValue, TTrx = DurableQueries> {
  readonly kind: string;
  readonly parseParams: (value: unknown) => TParams;
  readonly steps: readonly RunnableStep<TTrx>[];

  // whether a recovery writes the recovery move of an open operation and leaves it unrun, for the
  // program to start with `runDeferred` once what its steps need exists
  readonly isRecoveryDeferred: boolean;
}

interface OperationSpec<TParams extends JsonValue, TTrx> {
  readonly kind: string;
  readonly isRecoveryDeferred?: boolean;
  readonly parseParams: (value: unknown) => TParams;
  readonly steps: Readonly<
    Record<string, StepDefinition<TParams, TTrx> | FinalStepDefinition<TParams, TTrx>>
  >;
}

export function defineOperation<TParams extends JsonValue, TTrx = DurableQueries>(
  spec: OperationSpec<TParams, TTrx>,
): OperationDefinition<TParams, TTrx> {
  const steps = Object.entries(spec.steps).map(([name, step]) =>
    toRunnableStep(name, step, spec.parseParams),
  );

  invariant(steps.length > 0, `operation ${spec.kind} has no steps`);
  requireOneWayAfterFinal(spec.kind, steps);

  return {
    kind: spec.kind,
    parseParams: spec.parseParams,
    steps,
    isRecoveryDeferred: spec.isRecoveryDeferred ?? false,
  };
}

function toRunnableStep<TParams extends JsonValue, TTrx>(
  name: string,
  step: StepDefinition<TParams, TTrx> | FinalStepDefinition<TParams, TTrx>,
  parseParams: (value: unknown) => TParams,
): RunnableStep<TTrx> {
  const begin = step.start;
  const undo = step.undo;
  const resolve = step.resolve;

  invariant(
    resolve === undefined || step.onRestart === 'unknown',
    `step ${name} gives resolve with the ${step.onRestart} rule: only an unknown step resolves`,
  );

  return {
    name,
    isFinal: step.isFinal === true,
    onRestart: step.onRestart,
    start: begin === undefined ? null : (ctx) => begin({ ...ctx, params: parseParams(ctx.params) }),
    run: (ctx) => {
      const parsed = { ...ctx, params: parseParams(ctx.params) };

      return step.isFinal === true ? runFinalStep(step, parsed) : step.run(parsed);
    },
    undo: undo === undefined ? null : (ctx) => undo({ ...ctx, params: parseParams(ctx.params) }),
    resolve:
      resolve === undefined ? null : (ctx) => resolve({ ...ctx, params: parseParams(ctx.params) }),
  };
}

async function runFinalStep<TParams, TTrx>(
  step: FinalStepDefinition<TParams, TTrx>,
  ctx: StepContext<TParams>,
): Promise<StepOutput<TTrx>> {
  const output = await step.run(ctx);

  if (output.kind === 'done') {
    return output;
  }

  throw output.kind === 'unchanged' ? new StepUnchangedError(output.why) : new Error(output.why);
}

// A step after the final one can only go forward: no undo reaches it, and a restart runs it again
function requireOneWayAfterFinal<TTrx>(kind: string, steps: readonly RunnableStep<TTrx>[]): void {
  const finalPosition = steps.findIndex((step) => step.isFinal);

  if (finalPosition === -1) {
    return;
  }

  for (const step of steps.slice(finalPosition + 1)) {
    invariant(
      !step.isFinal && step.undo === null && step.start === null && step.onRestart === 'rerun',
      `operation ${kind} has step ${step.name} after its final step: it must rerun, with no undo and no start`,
    );
  }
}
