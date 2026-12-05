import type { ImpAttributes } from '@impz/api';
import type { ImpEventsAfter } from '../platform/db/read-imp-events-after';
import { toImpAttributes } from '../platform/db/to-imp-attributes';

interface LoggedImpsRead {
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;

  // only a change with a lower seq counts
  readonly beforeSeq: number;
}

const READ_LIMIT = 500;

// Each imp name with the imp as its last change before `beforeSeq` left it, a removed imp included.
// A name with no change in the log, as after a prune, is left out.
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

      if (logged.ev === 'ImpAdded' || logged.ev === 'ImpChanged' || logged.ev === 'ImpRemoved') {
        found.set(logged.imp.name, toImpAttributes(logged.imp));
      }
    }

    if (!page.hasMore) {
      return found;
    }

    after = page.throughSeq;
  }
}
