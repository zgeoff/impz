import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpEventsAfter } from '../../platform/db/read-imp-events-after';
import { toImpAttributes } from '../../platform/db/to-imp-attributes';

interface LoggedImpsRead {
  readonly readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>;

  // only a change with a lower seq counts
  readonly beforeSeq: number;
}

const READ_LIMIT = 500;

// an event that holds the imp's whole record
export type ImpRecordEvent = Extract<
  LoggedImpEvent,
  { readonly ev: 'ImpAdded' | 'ImpChanged' | 'ImpRemoved' }
>;

export type LoggedImp = ReturnType<typeof toLoggedImp>;

export function toLoggedImp(imp: ImpRecord) {
  return { attributes: toImpAttributes(imp), isHidden: imp.claim?.isHidden === true };
}

// Each imp ID with the imp as its last change before `beforeSeq` left it. A removed imp, and an
// imp with no change in the log, as after a prune, are left out.
export async function readLoggedImps(
  read: Readonly<LoggedImpsRead>,
): Promise<Map<string, LoggedImp>> {
  const found = new Map<string, LoggedImp>();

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
        found.set(logged.imp.id, toLoggedImp(logged.imp));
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
