import type { DurableLog } from '../types';
import type { Operation } from './read-operation';

export function logUnknownOperation(log: DurableLog, operation: Operation): void {
  if (operation.state === 'queued' || operation.state === 'running') {
    log.warning(
      'operation {operationId} stays open: this version does not know its kind {kind}, or one of its steps',
      { operationId: operation.id, kind: operation.kind },
    );
  }
}
