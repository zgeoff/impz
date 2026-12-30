import { P, match } from 'ts-pattern';
import type { ImpEventsAfter } from '../../platform/db/read-imp-events-after';
import type { ImpRecordEvent } from './read-logged-imps';

export type NextChange =
  | { readonly kind: 'read'; readonly change: ImpRecordEvent | undefined }

  // the log no longer shows which change came first after the event
  | { readonly kind: 'unknown' };

interface NextChanges {
  readonly readNext: (impId: string, eventSeq: number) => Promise<NextChange>;
}

const READ_LIMIT = 500;

// Finds an imp's first change after an event that names it, for a reader that goes through the log
// in order. Each read goes on from where the last one ended, so a replay that names many imps
// reads the log once.
export function buildNextChanges(
  readAfter: (after: number, limit: number) => Promise<ImpEventsAfter>,
): NextChanges {
  const next = new Map<string, ImpRecordEvent>();

  let through = 0;

  return {
    readNext: async (impId, eventSeq) => {
      through = Math.max(through, eventSeq);

      for (;;) {
        const page = await readAfter(through, READ_LIMIT);

        // a prune passed the event, so a change after it may be gone
        if (page.kind === 'reset') {
          return { kind: 'unknown' };
        }

        for (const logged of page.events) {
          match(logged)
            .with({ ev: P.union('ImpAdded', 'ImpChanged', 'ImpRemoved') }, (changed) => {
              if (!next.has(changed.imp.id)) {
                next.set(changed.imp.id, changed);
              }
            })
            .otherwise(() => {});
        }

        through = page.throughSeq;

        if (!page.hasMore) {
          const change = next.get(impId);

          return change !== undefined && change.seq < eventSeq
            ? { kind: 'unknown' }
            : { kind: 'read', change };
        }
      }
    },
  };
}
