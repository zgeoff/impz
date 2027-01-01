import { EVENT_VERSION } from '@impz/api';
import type { Imp, ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';
import { toApiCheckpoint } from '../../api/to-api-checkpoint';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { SeenEvent } from './pick-seen-event';

interface ImpViews {
  readonly readFull: (imp: ImpRecord) => Promise<Imp>;

  // a caller who lost sight of the imp may read nothing of how it is now
  readonly readRecord: (imp: ImpRecord, atMs: number) => Imp;
}

// the imp is presented as the stream reads the event, so its live fields, such as RAM in use,
// are those of the read
export function readApiEvent(
  event: Readonly<SeenEvent>,
  views: ImpViews,
  logId: string,
): Promise<ImpEvent> {
  // oxlint-disable-next-line id-length -- `v` is the event format's version field
  const envelope = { v: EVENT_VERSION, at: event.at, seq: event.seq, logId } as const;

  return match(event)
    .returnType<Promise<ImpEvent>>()
    .with({ ev: 'ImpAdded' }, async (added) => ({
      ...envelope,
      ev: 'ImpAdded',
      reason: added.reason,
      imp: await views.readFull(added.imp),
    }))
    .with({ ev: 'ImpChanged' }, async (changed) => ({
      ...envelope,
      ev: 'ImpChanged',
      reason: changed.reason,
      imp: await views.readFull(changed.imp),
      ...(changed.detail !== undefined && { detail: changed.detail }),
    }))
    .with({ ev: 'ImpRemoved' }, async (removed) => ({
      ...envelope,
      ev: 'ImpRemoved',
      imp: await match(removed.cause)
        .with('removed', () => views.readFull(removed.imp))
        .with('out-of-sight', () => views.readRecord(removed.imp, event.at.getTime()))
        .exhaustive(),
    }))
    .with({ ev: P.union('CheckpointAdded', 'CheckpointRemoved') }, (written) =>
      Promise.resolve({
        ...envelope,
        ev: written.ev,
        name: written.name,
        impId: written.checkpoint.impId,
        checkpoint: toApiCheckpoint(written.checkpoint),
      }),
    )
    .with({ ev: P.union('GovernorDecision', 'AgentExec', 'broker.setup-failed') }, (named) => {
      const { impId, imp: _, ...written } = named;

      return Promise.resolve({ ...written, ...(impId !== null && { impId }), ...envelope });
    })
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (moved) =>
      Promise.resolve({ ...envelope, ev: moved.ev, name: moved.name, impId: moved.impId }),
    )
    .exhaustive();
}
