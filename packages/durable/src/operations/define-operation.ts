import invariant from 'tiny-invariant';
import type { DurableQueries } from '../durable-tables';
import type { JsonValue } from '../json-value';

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

export type StepDefinition<TParams, TTrx> =
  | KnownRestartStep<TParams, TTrx>
  | UnknownRestartStep<TParams, TTrx>;

export interface RunnableStep<TTrx> {
  readonly name: string;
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
  readonly steps: Readonly<Record<string, StepDefinition<TParams, TTrx>>>;
}

export function defineOperation<TParams extends JsonValue, TTrx = DurableQueries>(
  spec: OperationSpec<TParams, TTrx>,
): OperationDefinition<TParams, TTrx> {
  const steps = Object.entries(spec.steps).map(([name, step]) =>
    toRunnableStep(name, step, spec.parseParams),
  );

  invariant(steps.length > 0, `operation ${spec.kind} has no steps`);

  return {
    kind: spec.kind,
    parseParams: spec.parseParams,
    steps,
    isRecoveryDeferred: spec.isRecoveryDeferred ?? false,
  };
}

function toRunnableStep<TParams extends JsonValue, TTrx>(
  name: string,
  step: StepDefinition<TParams, TTrx>,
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
    onRestart: step.onRestart,
    start: begin === undefined ? null : (ctx) => begin({ ...ctx, params: parseParams(ctx.params) }),
    run: (ctx) => step.run({ ...ctx, params: parseParams(ctx.params) }),
    undo: undo === undefined ? null : (ctx) => undo({ ...ctx, params: parseParams(ctx.params) }),
    resolve:
      resolve === undefined ? null : (ctx) => resolve({ ...ctx, params: parseParams(ctx.params) }),
  };
}
