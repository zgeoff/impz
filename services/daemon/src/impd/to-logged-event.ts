import type { Imp } from '@impz/api';
import invariant from 'tiny-invariant';
import { P, match } from 'ts-pattern';
import { toApiCheckpoint } from '../api/to-api-checkpoint';
import type { LoggedImpEvent } from '../core/events/imp-log-entry';
import { toEventImps } from '../core/events/to-event-imps';
import type { StoredImp } from '../core/write-imp/stored-imp';
import { toImpAttributes } from '../core/write-imp/to-imp-attributes';
import type { EventAndOperationDeps } from './create-parts';

type EventPage = Awaited<ReturnType<EventAndOperationDeps['events']['readAfter']>>;

type LoggedEvent = Extract<EventPage, { kind: 'events' }>['events'][number];

interface LoggedImpViews {
  readonly readFull: (imp: StoredImp) => Promise<Imp>;
  readonly readThen: (imp: StoredImp, atMs: number) => Imp;
}

export function toLoggedEvent(event: LoggedImpEvent, views: LoggedImpViews): LoggedEvent {
  const place = { seq: event.seq, at: event.at };
  const imps = toEventImps(event);
  const imp = imps.imp === null ? null : toLoggedImp(imps.imp, views);
  const was = imps.was === null ? null : toLoggedImp(imps.was, views);

  return match(event)
    .returnType<LoggedEvent>()
    .with({ ev: P.union('ImpAdded', 'ImpRemoved') }, (written) => {
      invariant(imp, 'the event of an imp logs the imp');

      return { ...place, ev: written.ev, imp };
    })
    .with({ ev: 'ImpChanged' }, (changed) => {
      invariant(imp, 'the event of an imp logs the imp');

      return {
        ...place,
        ev: 'ImpChanged',
        imp,
        reason: changed.reason,
        detail: changed.detail ?? null,
        was,
      };
    })
    .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (written) => ({
      ...place,
      ev: 'PartEvent',
      imp,
      body: {
        ev: written.ev,
        name: written.name,
        impID: written.checkpoint.impId,
        checkpoint: toApiCheckpoint(written.checkpoint),
      },
    }))
    .with({ ev: P.union('GovernorDecision', 'AgentExec', 'broker.setup-failed') }, (named) => {
      const { impId, imp: _imp, seq: _seq, at: _at, ...written } = named;

      return {
        ...place,
        ev: 'PartEvent',
        imp,
        body: { ...written, ...(impId !== null && { impID: impId }) },
      };
    })
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (moved) => ({
      ...place,
      ev: 'PartEvent',
      imp,
      body: { ev: moved.ev, name: moved.name, impID: moved.impId },
    }))
    .exhaustive();
}

type LoggedImp = Extract<LoggedEvent, { ev: 'ImpAdded' }>['imp'];

function toLoggedImp(imp: StoredImp, views: LoggedImpViews): LoggedImp {
  return {
    ...toImpAttributes(imp),

    // an event from before builders had a claim names them by their kind alone
    isHidden: imp.claim?.isHidden === true || imp.isBuilder,
    readFull: () => views.readFull(imp),
    showThen: (atMs) => views.readThen(imp, atMs),
  };
}
