import { getErrorMessage } from '@impz/shared';
import type { DurableLog } from '../types';
import type { Operation, OperationStep } from './read-operation';

export function logUnsettledStep(
  log: DurableLog,
  operation: Operation,
  step: OperationStep,
  error: unknown,
): void {
  log.warning('step {step} of operation {operationId} is not settled: {error}', {
    step: step.name,
    operationId: operation.id,
    error: getErrorMessage(error),
  });
}
