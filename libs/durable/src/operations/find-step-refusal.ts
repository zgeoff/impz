import { P, match } from 'ts-pattern';
import type { StepEffect } from './create-step-effects';

interface StepRefusal {
  readonly cause: unknown;
}

// what kept a step from its work, whether it threw it or answered it; null when the work is done
export function findStepRefusal<TTrx>(effect: StepEffect<TTrx>): StepRefusal | null {
  return match<StepEffect<TTrx>, StepRefusal | null>(effect)
    .with({ kind: 'failed' }, (failed) => ({ cause: failed.error }))
    .with(
      { kind: 'ran', output: { kind: P.union('failed', 'unchanged', 'unsettled') } },
      (ran) => ({
        cause: new Error(ran.output.why),
      }),
    )
    .with({ kind: 'ran' }, () => null)
    .exhaustive();
}
