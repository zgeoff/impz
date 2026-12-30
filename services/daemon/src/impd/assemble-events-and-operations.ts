import { publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import type { EventAndOperationDeps } from '../features/events-and-operations/create-events-and-operations';
import { requireLiveCredential } from '../platform/db/require-live-credential';
import { listCallerImps } from '../services/access/list-caller-imps';
import type { ImpLists } from '../services/access/list-caller-imps';
import type { Part } from './types';

export interface EventsAssembly extends Pick<EventAndOperationDeps, 'db' | 'operations'> {
  readonly imps: EventAndOperationDeps['imps'] & ImpLists;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

// An event shows an imp with the fields that every other part adds.
export function assembleEventsAndOperations(options: EventsAssembly, others: readonly Part[]) {
  const now = options.clock.now;
  const readFields = makeImpFieldReader(publicParts, others, options.clock);

  return createEventsAndOperations({
    ...options,
    now,
    listCallerImps: (caller) => listCallerImps(options.imps, caller),
    readEventViews: (listed) =>
      readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
    requireLive: (queries, principal) => requireLiveCredential(queries, principal, now()),
  });
}
