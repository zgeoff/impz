import { publicParts } from '@impz/api';
import type { Imp } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { PartAccess } from '../api/types';
import { GROW_KIND } from '../core/events/constants';
import type { ImpEventLog } from '../core/events/create-imp-event-log';
import { LIFE_KINDS } from '../core/make-caller-runner';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { Imp as CoreImp } from '../core/write-imp/imp';
import type { StoredImp } from '../core/write-imp/stored-imp';
import { startTimerAt } from '../platform/process/start-timer-at';
import { createCallerChecks } from '../services/access/create-caller-checks';
import { listCallerImps } from '../services/access/list-caller-imps';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { buildImpdLog } from './build-impd-log';
import type { EventAndOperationDeps } from './create-parts';
import { createWorkJournal } from './create-work-journal';
import type { WorkJournalCore, WorkJournalSources } from './create-work-journal';
import { toLoggedEvent } from './to-logged-event';
import type { Part } from './types';
import type { WiredImpViews } from './wire-imp-views';

export interface EventAndOperationWiring {
  readonly governed: Pick<WorkJournalSources, 'operations'> & {
    readonly templateOperation: { readonly definition: { readonly kind: string } };
    readonly cleanUpOperation: { readonly definition: { readonly kind: string } };
    readonly backupOperations: { readonly interruptions: ReadonlyMap<string, string> };
    readonly beginner: Pick<WorkJournalSources, 'readWork' | 'waitForWork'>;
  };
  readonly imps: {
    readonly listImps: (include: (imp: StoredImp) => boolean) => Promise<StoredImp[] | Refused>;
    readonly events: Pick<ImpEventLog, 'changes' | 'readHead' | 'readLogID' | 'readAfter'>;
  };
  readonly views: Pick<WiredImpViews, 'toApi' | 'readViews' | 'showThen'>;
}

interface EventAndOperationCore extends WorkJournalCore {
  readonly readCredential: PartAccess['readCredential'];
  readonly imps: {
    readonly listImps: (which: 'shown' | 'all') => Promise<readonly CoreImp[]>;
  };
}

// An event shows an imp with the fields that every other part adds.
export function wireEventAndOperationDeps(
  core: EventAndOperationCore,
  clock: Pick<Clock, 'now' | 'schedule'>,
  wiring: EventAndOperationWiring,
  others: readonly Part[],
): EventAndOperationDeps {
  const now = clock.now;
  const events = wiring.imps.events;
  const views = wiring.views;
  const readPartFields = makeImpFieldReader(publicParts, others, clock);

  const readShown = (listed: Imp[]): Promise<Imp[]> =>
    readPartFields === null ? Promise.resolve(listed) : readPartFields(listed, [], null);

  const loggedViews: Parameters<typeof toLoggedEvent>[1] = {
    readFull: async (imp) => {
      const view = await views.toApi({ ...imp, sleepVMID: imp.sleepVMID ?? null });
      const [shown] = await readShown([view]);

      invariant(shown);

      return shown;
    },
    readThen: views.showThen,
  };

  return {
    now,
    clock,
    log: buildImpdLog('events'),
    startTimerAt: (fire, atMs) => startTimerAt(fire, atMs, { now }),
    events: {
      changes: events.changes,
      readHead: () => events.readHead(),
      readLogID: () => events.readLogID(),
      readAfter: async (after, limit) => {
        const page = await events.readAfter(after, limit);

        return page.kind === 'reset'
          ? page
          : { ...page, events: page.events.map((event) => toLoggedEvent(event, loggedViews)) };
      },
    },
    listImps: async (sight) => {
      const listed = await listCallerImps(
        {
          listImps: core.imps.listImps,
          readViews: async (include) => {
            const listing = await wiring.imps.listImps(include);

            return isRefused(listing) ? listing : views.readViews(listing);
          },
        },
        { principal: sight.caller.principal, nowMs: sight.nowMs },
      );

      return isRefused(listed) ? listed : readShown(listed);
    },
    access: {
      ...createCallerChecks({ readCredential: core.readCredential, now }),
      isWorkVisible: (sight, work) =>
        isOperationVisible({ principal: sight.caller.principal, nowMs: sight.nowMs }, work),
    },
    works: createWorkJournal(core, {
      listImps: core.imps.listImps,
      operations: wiring.governed.operations,
      askedKinds: [wiring.governed.templateOperation.definition.kind, GROW_KIND],
      lifeKinds: LIFE_KINDS,
      hostWork: new Map([
        [wiring.governed.cleanUpOperation.definition.kind, null],
        ...wiring.governed.backupOperations.interruptions,
      ]),
      ...wiring.governed.beginner,
    }),
  };
}
