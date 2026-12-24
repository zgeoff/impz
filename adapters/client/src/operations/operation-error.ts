import type { Operation } from '@impz/api';

// The operation ended without doing its work. `code` is the operation's own, such as
// RAM_BUDGET_EXCEEDED.
export class OperationError extends Error {
  override name = 'OperationError';

  readonly code: string;

  readonly operation: Operation;

  constructor(operation: Operation) {
    super(operation.error?.message ?? `operation ${operation.id} ended ${operation.state}`);

    this.code = operation.error?.code ?? operation.state;
    this.operation = operation;
  }
}
