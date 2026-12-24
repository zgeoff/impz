import type { RunnableStep } from './define-operation';
import type { Operation } from './read-operation';

// Whether this program can run each stored step. Another version of the program may have stored a
// kind or a step that this one lacks: its operation stays open, and nobody guesses at its effects.
export function probeKnownSteps<TTrx>(
  operation: Operation,
  steps: readonly RunnableStep<TTrx>[] | undefined,
): boolean {
  return (
    steps !== undefined && operation.steps.every((step) => steps[step.position]?.name === step.name)
  );
}
