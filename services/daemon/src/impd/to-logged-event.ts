import type { Imp } from '@impz/api';
import { P, match } from 'ts-pattern';
import { toApiCheckpoint } from '../api/to-api-checkpoint';
import type { LoggedImpEvent } from '../core/events/imp-log-entry';
import type { ImpRecord } from '../core/rows/list-imps';
import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import type { EventAndOperationDeps } from './create-parts';

type EventPage = Awaited<ReturnType<EventAndOperationDeps['events']['readAfter']>>;

type LoggedEvent = Extract<EventPage, { kind: 'events' }>['events'][number];

type LoggedImp = Extract<LoggedEvent, { ev: 'ImpAdded' }>['imp'];

interface LoggedImpViews {
  readonly readFull: (imp: ImpRecord) => Promise<Imp>;
  readonly readThen: (imp: ImpRecord, atMs: number) => Imp;
}

export function toLoggedEvent(event: LoggedImpEvent, views: LoggedImpViews): LoggedEvent {
  const place = { seq: event.seq, at: event.at };
  const toImp = (imp: ImpRecord): LoggedImp => toLoggedImp(imp, views);
  const toNamedImp = (imp: ImpRecord | undefined) => (imp === undefined ? null : toImp(imp));

  return match(event)
    .returnType<LoggedEvent>()
    .with({ ev: P.union('ImpAdded', 'ImpRemoved') }, (written) => ({
      ...place,
      ev: written.ev,
      imp: toImp(written.imp),
    }))
    .with({ ev: 'ImpChanged' }, (changed) => ({
      ...place,
      ev: 'ImpChanged',
      imp: toImp(changed.imp),
      reason: changed.reason,
      detail: changed.detail ?? null,
      was: toNamedImp(changed.was),
    }))
    .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (written) => ({
      ...place,
      ev: 'PartEvent',
      imp: toNamedImp(written.imp),
      body: {
        ev: written.ev,
        name: written.name,
        impID: written.checkpoint.impId,
        checkpoint: toApiCheckpoint(written.checkpoint),
      },
    }))
    .with({ ev: P.union('GovernorDecision', 'AgentExec', 'broker.setup-failed') }, (named) => {
      const { impId, imp, seq: _seq, at: _at, ...written } = named;

      return {
        ...place,
        ev: 'PartEvent',
        imp: toNamedImp(imp),
        body: { ...written, ...(impId !== null && { impID: impId }) },
      };
    })
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (moved) => ({
      ...place,
      ev: 'PartEvent',
      imp: toNamedImp(moved.imp),
      body: { ev: moved.ev, name: moved.name, impID: moved.impId },
    }))
    .exhaustive();
}

function toLoggedImp(imp: ImpRecord, views: LoggedImpViews): LoggedImp {
  return {
    ...toImpAttributes(imp),

    // an event from before builders had a claim names them by their kind alone
    isHidden: imp.claim?.isHidden === true || imp.kind === 'builder',
    readFull: () => views.readFull(imp),
    showThen: (atMs) => views.readThen(imp, atMs),
  };
}
