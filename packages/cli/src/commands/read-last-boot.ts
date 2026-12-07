import type { ImpClient } from '@impz/client';
import { pickLastBoot } from '../output/pick-last-boot';
import type { LastBoot } from '../output/pick-last-boot';

const PAGE_LIMIT = 1000;

// The imp is read by its ID, which no other imp shares. impd keeps no record of its last boot
// beyond its event log, which it prunes after a retention window.
export async function readLastBoot(
  client: Readonly<Pick<ImpClient, 'events'>>,
  impID: string,
): Promise<LastBoot> {
  let last: LastBoot = { cause: 'unknown' };
  let cursor: { after: number; logId?: string } = { after: 0 };

  for (;;) {
    const page = await client.events.list({ ...cursor, limit: PAGE_LIMIT });

    last = pickLastBoot(page.events, impID, last);

    if (!page.hasMore) {
      return last;
    }

    cursor = { after: page.after, logId: page.logId };
  }
}
