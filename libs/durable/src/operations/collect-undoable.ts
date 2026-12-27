import type { RunnableStep } from './define-operation';

export function collectUndoable<TTrx>(steps: readonly RunnableStep<TTrx>[]): ReadonlySet<string> {
  return new Set(steps.filter((step) => step.undo !== null).map((step) => step.name));
}
