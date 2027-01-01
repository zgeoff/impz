import { readEventsAfter } from '@impz/durable';
import type { EventLogPage, StoredEvent } from '@impz/durable';
import type { ImpQueries } from '../../platform/db/open-database';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { ImpLogEntrySchema } from './imp-log-entry';
import type { LoggedImpEvent } from './imp-log-entry';

const OPERATION_EVENT_PREFIX = 'operation.';

export type ImpEventsAfter = EventLogPage<LoggedImpEvent>;

interface ReadImpEventsAfterInput {
  readonly after: number;
  readonly limit: number;
}

export async function readImpEventsAfter(
  db: ImpQueries,
  input: ReadImpEventsAfterInput,
): Promise<ImpEventsAfter> {
  const read = await readEventsAfter(db, input);

  if (read.kind === 'reset') {
    return read;
  }

  const events: LoggedImpEvent[] = [];

  for (const stored of read.events) {
    // An event of the core's own has no form for the API. Nor has a row that v9.0.0-rc.16 logged
    // for a step of an operation.
    if (stored.kind === 'core.event' || stored.kind.startsWith(OPERATION_EVENT_PREFIX)) {
      continue;
    }

    const logged = findLoggedEvent(stored);

    if (logged === null) {
      getImpdLogger('events').warning('skipped event {seq}, a {kind} that impd cannot read', {
        seq: stored.seq,
        kind: stored.kind,
      });
    } else {
      events.push(logged);
    }
  }

  return {
    kind: 'events',
    events,
    throughSeq: read.events.at(-1)?.seq ?? input.after,
    hasMore: read.events.length === input.limit,
  };
}

function findLoggedEvent(stored: StoredEvent): LoggedImpEvent | null {
  const parsed = ImpLogEntrySchema.safeParse(stored.payload);

  return parsed.success ? { ...parsed.data, seq: stored.seq, at: new Date(stored.at) } : null;
}
