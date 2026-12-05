import type { ImpAttributes } from '@impz/api';
import type { ImpEventsAfter } from '../platform/db/read-imp-events-after';
import { toImpAttributes } from '../platform/db/to-imp-attributes';

interface LoggedImpsRead {
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;

  // only a change with a lower seq counts
  readonly beforeSeq: number;
}

const READ_LIMIT = 500;

// Each imp ID with the imp as its last change before `beforeSeq` left it. A removed imp, and an
// imp with no change in the log, as after a prune, are left out.
export async function readLoggedImps(
  read: Readonly<LoggedImpsRead>,
): Promise<Map<string, ImpAttributes>> {
  const found = new Map<string, ImpAttributes>();

  let after = 0;

  for (;;) {
    const page = await read.readAfter(after, READ_LIMIT);

    if (page.kind === 'reset') {
      after = page.prunedThrough;
      continue;
    }

    for (const logged of page.events) {
      if (logged.seq >= read.beforeSeq) {
        return found;
      }

      if (logged.ev === 'ImpAdded' || logged.ev === 'ImpChanged') {
        found.set(logged.imp.id, toImpAttributes(logged.imp));
      }

      if (logged.ev === 'ImpRemoved') {
        found.delete(logged.imp.id);
      }
    }

    if (!page.hasMore) {
      return found;
    }

    after = page.throughSeq;
  }
}

interface LoggedAddRead {
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;
  readonly impId: string;

  // only a change with a higher seq counts
  readonly afterSeq: number;
}

// Whether the log holds the imp's ImpAdded past `afterSeq`, which shows the imp was created after
// an event at that seq, whatever the clock says.
export async function readIsAddedAfter(read: Readonly<LoggedAddRead>): Promise<boolean> {
  let after = read.afterSeq;

  for (;;) {
    const page = await read.readAfter(after, READ_LIMIT);

    if (page.kind === 'reset') {
      after = page.prunedThrough;
      continue;
    }

    if (page.events.some((logged) => logged.ev === 'ImpAdded' && logged.imp.id === read.impId)) {
      return true;
    }

    if (!page.hasMore) {
      return false;
    }

    after = page.throughSeq;
  }
}
