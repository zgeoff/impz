import type { DurableLog } from '../types';
import type { ChangeSignal } from './create-change-signal';
import type { Operation } from './read-operation';

export function createParking(log: DurableLog, changes: ChangeSignal) {
  const parked = new Map<string, { readonly why: string }>();

  const park = (operation: Operation, why: string): void => {
    parked.set(operation.id, { why });

    log.warning('operation {operationId} of kind {kind} parked: {why}', {
      operationId: operation.id,
      kind: operation.kind,
      why,
    });

    changes.notify();
  };

  const resume = (id: string): void => {
    if (parked.delete(id)) {
      changes.notify();
    }
  };

  return { park, resume, readParked: (id: string) => parked.get(id) ?? null };
}
