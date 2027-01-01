import { appendEvent } from '@impz/durable';
import type { ImpQueries } from '../../platform/db/open-database';
import { toJsonValue } from '../../platform/db/to-json-value';
import type { ImpID } from '../tables/types';
import type { Imp } from '../write-imp/imp';

export interface CoreEvent {
  readonly kind: string;
  readonly impID: ImpID | null;

  // stored as JSON, which leaves out a field that holds undefined
  readonly body: unknown;
  readonly imp: Imp | null;
  readonly was: Imp | null;
}

// Run it in the transaction of the change that the event tells of. A reader checks the event, and
// this doesn't: a value that the schema refuses would roll the change back.
export async function appendCoreEvent(
  db: ImpQueries,
  atMs: number,
  event: CoreEvent,
): Promise<void> {
  const { impID, ...payload } = event;

  await appendEvent(db, {
    kind: 'core.event',
    at: atMs,
    targetId: impID,
    operationId: null,
    payload: toJsonValue(payload),
  });
}
