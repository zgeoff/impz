import invariant from 'tiny-invariant';
import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';
import type { Operation } from './read-operation';

export type RestartRule = 'rerun' | 'fail' | 'unknown';

export interface StepContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;
  readonly signal: AbortSignal;
  readonly undoRecord: unknown;
  readonly writeUndo: (record: JsonValue) => Promise<void>;

  // Aborted when the program begins to stop. A step that turns a failure into its answer throws
  // instead once this is aborted, so the next start runs the step again.
  readonly stopping?: AbortSignal | undefined;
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

  // the same signal as a step's
  readonly stopping?: AbortSignal | undefined;
}

export interface ResolveContext<TParams> {
  readonly operationId: string;
  readonly targetId: string | null;
  readonly params: TParams;
  readonly undoRecord: unknown;
}

export type StepResolution = 'rerun' | 'succeeded' | 'fail';

type UndoOutput<TTrx> = void | ((trx: TTrx) => Promise<void>);

export interface StepOutput<TTrx> {
  readonly result?: JsonValue;
  readonly write?: (trx: TTrx) => Promise<void>;
}

interface StepStart<TParams, TTrx> {
  readonly start?: (
    ctx: StartContext<TParams>,
  ) => Promise<((trx: TTrx) => Promise<void>) | undefined>;
}

interface StepBase<TParams, TTrx> extends StepStart<TParams, TTrx> {
  readonly kind?: never;
  readonly run: (ctx: StepContext<TParams>) => Promise<StepOutput<TTrx> | undefined>;
  readonly undo?: (ctx: UndoContext<TParams>) => Promise<UndoOutput<TTrx>>;
}

interface KnownRestartStep<TParams, TTrx> extends StepBase<TParams, TTrx> {
  readonly onRestart: 'rerun' | 'fail';
  readonly resolve?: never;
}

interface UnknownRestartStep<TParams, TTrx> extends StepBase<TParams, TTrx> {
  readonly onRestart: 'unknown';
  readonly resolve?: (ctx: ResolveContext<TParams>) => Promise<StepResolution>;
}

export type FinalStepOutput<TTrx> =
  | (StepOutput<TTrx> & { readonly kind: 'done' })
  | {
      readonly kind: 'failed';
      readonly code: string;
      readonly why: string;
      readonly write: (trx: TTrx) => Promise<void>;
    }
  | { readonly kind: 'unchanged'; readonly why: string; readonly write?: never }
  | { readonly kind: 'unsettled'; readonly why: string; readonly write?: never };

interface OneWayStep<TParams, TTrx> extends StepStart<TParams, TTrx> {
  readonly onRestart: 'rerun';
  readonly undo?: never;
  readonly resolve?: never;
}

interface FinalStep<TParams, TTrx> extends OneWayStep<TParams, TTrx> {
  readonly kind: 'final';

  // A repeatable effect can need a fresh answer from a participant after a failed commit.
  readonly refreshOnRetry?: true;
  readonly run: (ctx: StepContext<TParams>) => Promise<FinalStepOutput<TTrx>>;
}

interface AfterStep<TParams, TTrx> extends OneWayStep<TParams, TTrx> {
  readonly kind: 'after';
  readonly refreshOnRetry?: true;
  readonly run: (ctx: StepContext<TParams>) => Promise<StepOutput<TTrx> | undefined>;
}

export type StepDefinition<TParams, TTrx> =
  | KnownRestartStep<TParams, TTrx>
  | UnknownRestartStep<TParams, TTrx>;

export type OperationStepDefinition<TParams, TTrx> =
  | StepDefinition<TParams, TTrx>
  | FinalStep<TParams, TTrx>
  | AfterStep<TParams, TTrx>;

export type StepResult<TTrx> =
  | FinalStepOutput<TTrx>
  | (StepOutput<TTrx> & { readonly kind?: never })
  | undefined;

export interface RunnableStep<TTrx> {
  readonly name: string;
  readonly kind: 'plain' | 'final' | 'after';
  readonly refreshOnRetry?: true;
  readonly onRestart: RestartRule;
  readonly start:
    | ((ctx: StartContext<unknown>) => Promise<((trx: TTrx) => Promise<void>) | undefined>)
    | null;
  readonly run: (ctx: StepContext<unknown>) => Promise<StepResult<TTrx>>;
  readonly undo: ((ctx: UndoContext<unknown>) => Promise<UndoOutput<TTrx>>) | null;
  readonly resolve: ((ctx: ResolveContext<unknown>) => Promise<StepResolution>) | null;
}

export interface OperationDefinition<TParams extends JsonValue, TTrx = DurableQueries> {
  readonly kind: string;
  readonly parseParams: (value: unknown) => TParams;
  readonly steps: readonly RunnableStep<TTrx>[];

  // After all steps have committed, sample the last external state before the success transaction.
  // A cut before that commit repeats the observation, including when no step remains to run.
  readonly prepareSuccess?: (operation: Operation) => Promise<StepOutput<TTrx>>;

  // whether a recovery writes the recovery move of an open operation and leaves it unrun, for the
  // program to start with `runDeferred` once what its steps need exists
  readonly isRecoveryDeferred: boolean;
  readonly canCancel?: false;

  // Work that the stop waits for or runs itself, such as one try to sleep or to boot. A step that
  // fails while the program stops is undone, and ends the operation, as at any other time.
  readonly isStopWork?: true;
}

interface OperationSpec<TParams extends JsonValue, TTrx> {
  readonly kind: string;
  readonly isRecoveryDeferred?: boolean;
  readonly canCancel?: false;
  readonly isStopWork?: true;
  readonly prepareSuccess?: (operation: Operation) => Promise<StepOutput<TTrx>>;
  readonly parseParams: (value: unknown) => TParams;
  readonly steps: Readonly<Record<string, OperationStepDefinition<TParams, TTrx>>>;
}

export function defineOperation<TParams extends JsonValue, TTrx = DurableQueries>(
  spec: OperationSpec<TParams, TTrx>,
): OperationDefinition<TParams, TTrx> {
  const steps = Object.entries(spec.steps).map(([name, step]) =>
    toRunnableStep(name, step, spec.parseParams),
  );

  invariant(steps.length > 0, `operation ${spec.kind} has no steps`);

  const finalPosition = steps.findIndex((step) => step.kind === 'final');

  invariant(
    spec.prepareSuccess === undefined || finalPosition !== -1,
    'a success check requires a final step',
  );

  for (const [position, step] of steps.entries()) {
    const followsFinal = finalPosition !== -1 && position > finalPosition;

    invariant(
      (step.kind === 'after') === followsFinal,
      `operation ${spec.kind} needs only after steps after its final step`,
    );
  }

  return {
    kind: spec.kind,
    parseParams: spec.parseParams,
    steps,
    ...(spec.prepareSuccess !== undefined && { prepareSuccess: spec.prepareSuccess }),
    isRecoveryDeferred: spec.isRecoveryDeferred ?? false,
    ...(spec.canCancel === false && { canCancel: false as const }),
    ...(spec.isStopWork === true && { isStopWork: true as const }),
  };
}

function toRunnableStep<TParams extends JsonValue, TTrx>(
  name: string,
  step: OperationStepDefinition<TParams, TTrx>,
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
    kind: step.kind ?? 'plain',
    ...(step.kind !== undefined && step.refreshOnRetry && { refreshOnRetry: true as const }),
    onRestart: step.onRestart,
    start: begin === undefined ? null : (ctx) => begin({ ...ctx, params: parseParams(ctx.params) }),
    run: (ctx) => step.run({ ...ctx, params: parseParams(ctx.params) }),
    undo: undo === undefined ? null : (ctx) => undo({ ...ctx, params: parseParams(ctx.params) }),
    resolve:
      resolve === undefined ? null : (ctx) => resolve({ ...ctx, params: parseParams(ctx.params) }),
  };
}
