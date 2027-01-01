import { appendEvent } from '@impz/durable';
import type { ImpQueries } from '../../platform/db/open-database';
import { toJsonValue } from '../../platform/db/to-json-value';
import type { Imp } from '../write-imp/imp';
import type { NewEvent } from './events';

interface CoreEvent extends NewEvent {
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
