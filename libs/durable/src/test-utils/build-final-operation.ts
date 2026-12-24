import { match } from 'ts-pattern';
import type { DurableQueries } from '../durable-tables';
import { defineOperation } from '../operations/define-operation';
import type { FinalStepOutput, OperationDefinition } from '../operations/define-operation';
import { parseRecordingParams } from './build-recording-operation';
import type { RecordingParams } from './build-recording-operation';

type FinalAnswer = 'done' | 'unchanged' | 'unsettled' | 'throw' | 'write-fails';

interface FinalOperationOptions {
  readonly effects: string[];

  // what the final step answers, in order, and `done` once they run out
  readonly answers: readonly FinalAnswer[];

  // how many times the step after the final one throws
  readonly bootFailures?: number;
  readonly onStep?: (name: string, operationId: string) => Promise<void>;
}

// three steps with the final one in the middle: stage, swap and boot
export function buildFinalOperation(
  options: Readonly<FinalOperationOptions>,
): OperationDefinition<RecordingParams> {
  const answers = [...options.answers];
  const failures = { left: options.bootFailures ?? 0 };

  const enter = async (name: string, operationId: string): Promise<void> => {
    options.effects.push(name);

    await options.onStep?.(name, operationId);
  };

  return defineOperation<RecordingParams>({
    kind: 'shelf.swap',
    parseParams: parseRecordingParams,
    steps: {
      stage: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await enter('stage', ctx.operationId);

          return {};
        },
        undo: (ctx) => enter('undo stage', ctx.operationId),
      },
      swap: {
        isFinal: true,
        onRestart: 'rerun',
        run: async (ctx) => {
          await enter('swap', ctx.operationId);

          return buildAnswer(answers.shift() ?? 'done');
        },
      },
      boot: {
        onRestart: 'rerun',
        run: async (ctx) => {
          await enter('boot', ctx.operationId);

          if (failures.left > 0) {
            failures.left -= 1;
            throw new Error('the boot threw');
          }

          return {};
        },
      },
    },
  });
}

function buildAnswer(answer: FinalAnswer): FinalStepOutput<DurableQueries> {
  return match(answer)
    .returnType<FinalStepOutput<DurableQueries>>()
    .with('done', () => ({ kind: 'done' }))
    .with('unchanged', 'unsettled', (kind) => ({ kind, why: 'the shelf is odd' }))
    .with('write-fails', () => ({
      kind: 'done',
      write: () => Promise.reject(new Error('the write failed')),
    }))
    .with('throw', () => {
      throw new Error('the swap threw');
    })
    .exhaustive();
}
