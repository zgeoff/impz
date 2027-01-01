import { toTagged } from '@zgeoff/std';
import { P, match } from 'ts-pattern';
import type { ImpLogEntry } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';
import { toJsonValue } from '../../platform/db/to-json-value';
import type { ImpID } from '../tables/types';
import type { NewEvent } from './events';

interface CoreFact {
  readonly event: NewEvent;
  readonly imp: ImpRecord | null;
  readonly was: ImpRecord | null;
}

// What the core logs in its own words for an entry that the API reads. Null for an entry that a
// feature writes.
export function toCoreFact(entry: Readonly<ImpLogEntry>): CoreFact | null {
  return match(entry)
    .returnType<CoreFact | null>()
    .with({ ev: 'ImpAdded' }, (added) => ({
      event: { kind: 'created', impID: toTagged<ImpID>(added.imp.id), body: {} },
      imp: added.imp,
      was: null,
    }))
    .with({ ev: 'ImpRemoved' }, (removed) => ({
      event: { kind: 'removed', impID: toTagged<ImpID>(removed.imp.id), body: {} },
      imp: null,
      was: removed.imp,
    }))
    .with({ ev: 'ImpChanged' }, (changed) => ({
      event: {
        kind: changed.reason,
        impID: toTagged<ImpID>(changed.imp.id),
        body: toJsonValue(changed.detail ?? {}),
      },
      imp: changed.imp,
      was: changed.was ?? null,
    }))
    .with({ ev: 'GovernorDecision' }, (decision) => {
      const { ev, impId, imp, ...body } = decision;

      return {
        event: {
          kind: ev,
          impID: impId === null ? null : toTagged<ImpID>(impId),
          body: toJsonValue(body),
        },
        imp: imp ?? null,
        was: null,
      };
    })
    .with(
      {
        ev: P.union(
          'CheckpointAdded',
          'CheckpointRemoved',
          'AgentExec',
          'MoveStarted',
          'MoveAborted',
          'broker.setup-failed',
        ),
      },
      () => null,
    )
    .exhaustive();
}
