import type { Operation } from './read-operation';

export function decideRecovery(
  operation: Operation,
  definition:
    | { readonly steps: readonly { readonly name: string; readonly kind: string }[] }
    | undefined,
): string | null {
  if (definition === undefined) {
    return `no operation of kind ${operation.kind} is defined`;
  }

  if (
    (definition.steps.find((step) => step.kind === 'final')?.name ?? null) !==
      operation.finalStep ||
    definition.steps.length !== operation.steps.length ||
    definition.steps.some((step, position) => step.name !== operation.steps[position]?.name)
  ) {
    return `the stored steps of ${operation.kind} differ from its definition`;
  }

  return null;
}
