import type { Operation } from '@impz/api';
import { formatTable } from './format-output';

export function formatOperations(operations: readonly Operation[]): string {
  return formatTable(
    ['ID', 'KIND', 'IMP', 'STATE', 'STEP', 'CREATED'],
    operations.map((operation) => [
      operation.id,
      operation.kind,
      operation.impId ?? '-',
      operation.state,
      operation.currentStep ?? '-',
      operation.createdAt.toISOString(),
    ]),
  );
}
