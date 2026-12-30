import type { EventCursor, EventPage } from '@impz/api';
import { pickLastBoot } from '../output/pick-last-boot';
import type { LastBoot } from '../output/pick-last-boot';

const PAGE_LIMIT = 1000;

interface EventsClient {
  readonly imps: unknown;

  // absent in a build without Events and operations
  readonly events?: {
    readonly list: (input: EventCursor & { readonly limit: number }) => Promise<EventPage>;
  };
}

// The imp is read by its ID, which no other imp shares. impd keeps no record of its last boot
// beyond its event log, which it prunes after a retention window.
export async function readLastBoot(client: EventsClient, impID: string): Promise<LastBoot> {
  let last: LastBoot = { cause: 'unknown' };
  let cursor: { after: number; logId?: string } = { after: 0 };

  if (client.events === undefined) {
    return last;
  }

  for (;;) {
    const page = await client.events.list({ ...cursor, limit: PAGE_LIMIT });

    last = pickLastBoot(page.events, impID, last);

    if (!page.hasMore) {
      return last;
    }

    cursor = { after: page.after, logId: page.logId };
  }
}
