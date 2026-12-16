import { match } from 'ts-pattern';
import type { RestartRule, StepResolution } from './define-operation';
import type { Operation, OperationStep } from './read-operation';

export type RecoveryMove =
  | { readonly kind: 'resume' }
  | { readonly kind: 'succeed-step'; readonly step: OperationStep }
  | { readonly kind: 'fail-step'; readonly step: OperationStep }
  | { readonly kind: 'fail-between-steps'; readonly step: OperationStep }
  | { readonly kind: 'unknown-step'; readonly step: OperationStep };

export function pickRecoveryMove(
  operation: Operation,
  restartRules: ReadonlyMap<string, RestartRule>,
): RecoveryMove {
  const step = operation.steps.find((candidate) => candidate.state === 'running');

  if (operation.state !== 'running' || operation.ending !== null) {
    return { kind: 'resume' };
  }

  if (step === undefined) {
    return pickBetweenStepsMove(operation, restartRules);
  }

  return match(restartRules.get(step.name) ?? 'rerun')
    .with('rerun', () => ({ kind: 'resume' as const }))
    .with('fail', () => ({ kind: 'fail-step' as const, step }))
    .with('unknown', () => ({ kind: 'unknown-step' as const, step }))
    .exhaustive();
}

// A restart that cut an operation after a recovery commit and before the next step started leaves
// nothing in doubt, but a `fail` step can't run in a process that did not run the steps before it.
function pickBetweenStepsMove(
  operation: Operation,
  restartRules: ReadonlyMap<string, RestartRule>,
): RecoveryMove {
  const next = operation.steps.find((candidate) => candidate.state !== 'succeeded');

  if (next?.state === 'queued' && next.position > 0 && restartRules.get(next.name) === 'fail') {
    return { kind: 'fail-between-steps', step: next };
  }

  return { kind: 'resume' };
}

export function pickResolutionMove(step: OperationStep, resolution: StepResolution): RecoveryMove {
  return match(resolution)
    .with('rerun', () => ({ kind: 'resume' as const }))
    .with('succeeded', () => ({ kind: 'succeed-step' as const, step }))
    .with('fail', () => ({ kind: 'fail-step' as const, step }))
    .exhaustive();
}
