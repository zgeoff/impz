import { once } from 'node:events';
import type { DurableQueries } from '../durable-tables';
import { appendEvent } from '../events/append-event';
import type { JsonValue } from '../json-value';
import { defineOperation } from '../operations/define-operation';
import type {
  OperationDefinition,
  ResolveContext,
  RestartRule,
  StepContext,
  StepDefinition,
  StepOutput,
  StepResolution,
} from '../operations/define-operation';

export interface RecordingStep {
  readonly name: string;
  readonly onRestart: RestartRule;
  readonly run: 'succeed' | 'fail' | 'hang' | 'wait-for-cancel';
  readonly undo: 'none' | 'succeed' | 'fail' | 'hang';
  readonly writesUndo: boolean;
  readonly result: JsonValue | null;
  readonly start: 'none' | 'write' | 'write-fails' | 'throw';
  readonly writesEvent: string | null;
  readonly writeFails: boolean;
  readonly resolve: 'none' | 'throw' | StepResolution;
}

export interface RecordingParams {
  readonly label: string;
  readonly [key: string]: JsonValue;
}

export interface ResolveCall extends ResolveContext<RecordingParams> {
  readonly step: string;
}

export function buildRecordingOperation(
  kind: string,
  steps: readonly RecordingStep[],
  effects: string[],
  resolveCalls: ResolveCall[] = [],
): OperationDefinition<RecordingParams> {
  return defineOperation<RecordingParams>({
    kind,
    parseParams: parseRecordingParams,
    steps: Object.fromEntries(
      steps.map((step) => [step.name, buildStep(step, effects, resolveCalls)]),
    ),
  });
}

export function parseRecordingParams(value: unknown): RecordingParams {
  if (
    typeof value === 'object' &&
    value !== null &&
    'label' in value &&
    typeof value.label === 'string'
  ) {
    return { label: value.label };
  }

  throw new Error(`the params ${JSON.stringify(value)} have no label`);
}

function buildStep(
  step: RecordingStep,
  effects: string[],
  resolveCalls: ResolveCall[],
): StepDefinition<RecordingParams, DurableQueries> {
  const undoPart = buildUndo(step, effects);
  const run = (ctx: StepContext<RecordingParams>) => runRecordingStep(step, ctx, effects);
  const startPart = buildStart(step, effects);

  if (step.onRestart !== 'unknown') {
    return { onRestart: step.onRestart, run, ...startPart, ...undoPart };
  }

  return {
    onRestart: 'unknown',
    run,
    ...startPart,
    ...undoPart,
    ...buildResolve(step, resolveCalls),
  };
}

function buildUndo(
  step: RecordingStep,
  effects: string[],
): Pick<StepDefinition<RecordingParams, DurableQueries>, 'undo'> {
  if (step.undo === 'none') {
    return {};
  }

  return {
    undo: async () => {
      if (step.undo === 'fail') {
        throw new Error(`the undo of ${step.name} failed`);
      }

      effects.push(`undo ${step.name}`);

      if (step.undo === 'hang') {
        await Promise.withResolvers<void>().promise;
      }
    },
  };
}

async function runRecordingStep(
  step: RecordingStep,
  ctx: StepContext<RecordingParams>,
  effects: string[],
): Promise<StepOutput<DurableQueries>> {
  if (step.writesUndo) {
    await ctx.writeUndo({ step: step.name, label: ctx.params.label });
  }

  if (step.run === 'wait-for-cancel') {
    await once(ctx.signal, 'abort');

    throw new Error(`${step.name} saw the cancel`);
  }

  if (step.run === 'fail') {
    throw new Error(`${step.name} failed`);
  }

  effects.push(step.name);

  if (step.run === 'hang') {
    await Promise.withResolvers<void>().promise;
  }

  return {
    ...(step.result === null ? {} : { result: step.result }),
    ...(step.writesEvent === null ? {} : { write: makeEventWrite(step, step.writesEvent, ctx) }),
  };
}

function makeEventWrite(
  step: RecordingStep,
  kind: string,
  ctx: StepContext<RecordingParams>,
): (trx: DurableQueries) => Promise<void> {
  return async (trx) => {
    await appendEvent(trx, {
      at: 0,
      kind,
      targetId: ctx.targetId,
      operationId: ctx.operationId,
      payload: { label: ctx.params.label },
    });

    if (step.writeFails) {
      throw new Error(`the write of ${step.name} failed`);
    }
  };
}

function buildStart(
  step: RecordingStep,
  effects: string[],
): Pick<StepDefinition<RecordingParams, DurableQueries>, 'start'> {
  if (step.start === 'none') {
    return {};
  }

  return {
    start: (ctx) => {
      effects.push(`start ${step.name}`);

      if (step.start === 'throw') {
        return Promise.reject(new Error(`the start of ${step.name} failed`));
      }

      return Promise.resolve(async (trx) => {
        await appendEvent(trx, {
          at: 0,
          kind: `start.${step.name}`,
          targetId: ctx.targetId,
          operationId: ctx.operationId,
          payload: { label: ctx.params.label },
        });

        if (step.start === 'write-fails') {
          throw new Error(`the start write of ${step.name} failed`);
        }
      });
    },
  };
}

function buildResolve(
  step: RecordingStep,
  resolveCalls: ResolveCall[],
):
  | { readonly resolve: (ctx: ResolveContext<RecordingParams>) => Promise<StepResolution> }
  | Record<string, never> {
  const answer = step.resolve;

  if (answer === 'none') {
    return {};
  }

  return {
    resolve: (ctx) => {
      resolveCalls.push({ ...ctx, step: step.name });

      return answer === 'throw'
        ? Promise.reject(new Error(`the inspection of ${step.name} failed`))
        : Promise.resolve(answer);
    },
  };
}
