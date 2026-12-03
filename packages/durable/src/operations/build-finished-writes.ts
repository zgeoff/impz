import { buildStepWrites } from './build-step-writes';
import type { StepWrite } from './build-step-writes';
import type { StepOutput } from './define-operation';

export function buildFinishedWrites<TTrx>(output: StepOutput<TTrx> | undefined): StepWrite[] {
  return buildStepWrites({
    kind: 'effect-ran',
    hasWrite: output?.write !== undefined,
    result: output?.result,
  });
}
