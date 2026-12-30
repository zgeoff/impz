import type { Handlers } from '../../api/types';
import { createEventRoutes } from './create-event-routes';
import type { EventRouteDeps } from './create-event-routes';
import { createOperationRoutes } from './create-operation-routes';
import type { OperationRouteDeps } from './create-operation-routes';

export type EventAndOperationDeps = EventRouteDeps & OperationRouteDeps;

export function createEventsAndOperations(deps: EventAndOperationDeps) {
  const operations = createOperationRoutes(deps);

  const procedures: Handlers<'events-and-operations'> = {
    operations: {
      get: operations.read,
      list: operations.list,
      wait: operations.wait,
      cancel: operations.cancel,
    },
    events: createEventRoutes(deps),
  };

  return { name: 'events-and-operations' as const, procedures };
}
