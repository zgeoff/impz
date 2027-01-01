import { publicParts } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { ImpDatabase } from '../platform/db/open-database';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { listCallerImps } from '../services/access/list-caller-imps';
import { isHostManager } from '../services/access/principal/is-host-manager';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { requireAllowed } from '../services/access/principal/require-allowed';
import type { ImpLists } from '../services/access/types';
import type { EventAndOperationDeps } from './create-parts';
import { LIFE_KINDS } from './make-caller-runner';
import type { Part } from './types';
import type { WiredImpViews } from './wire-imp-views';

export interface EventAndOperationWiring {
  readonly governed: Pick<EventAndOperationDeps, 'operations'> & {
    readonly templateOperation: { readonly definition: { readonly kind: string } };
    readonly beginner: Pick<EventAndOperationDeps, 'readWork' | 'waitForWork'>;
  };
  readonly imps: Pick<EventAndOperationDeps['imps'], 'events' | 'listImpRecords'> &
    Pick<ImpLists, 'listImps'>;
  readonly views: Pick<WiredImpViews, 'toApi' | 'readViews' | 'readRecordApi'>;
}

// An event shows an imp with the fields that every other part adds.
export function wireEventAndOperationDeps(
  db: ImpDatabase,
  clock: Pick<Clock, 'now' | 'schedule'>,
  wiring: EventAndOperationWiring,
  others: readonly Part[],
): EventAndOperationDeps {
  const now = clock.now;
  const readFields = makeImpFieldReader(publicParts, others, clock);

  const imps = {
    events: wiring.imps.events,
    listImps: wiring.imps.listImps,
    listImpRecords: wiring.imps.listImpRecords,
    ...wiring.views,
  };

  return {
    access: {
      isHostManager,
      isImpVisible,
      isOperationVisible,
      requireAllowed,
      requireLive: (principal, queries = db) => requireLiveCredential(queries, principal, now()),
    },
    imps,
    operations: wiring.governed.operations,
    askedKinds: [wiring.governed.templateOperation.definition.kind],
    lifeKinds: LIFE_KINDS,
    readWork: wiring.governed.beginner.readWork,
    waitForWork: wiring.governed.beginner.waitForWork,
    clock,
    db,
    now,
    listCallerImps: (caller) => listCallerImps(imps, caller),
    readEventViews: (listed) =>
      readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
  };
}
