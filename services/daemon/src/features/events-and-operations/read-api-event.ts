import { EVENT_VERSION } from '@impz/api';
import type { Imp, ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';
import { toApiCheckpoint } from '../../platform/db/checkpoint-record';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { SeenEvent } from './pick-seen-event';

interface ImpViews {
  // the imp with the fields that other parts add, read now
  readonly readFull: (imp: ImpRecord) => Promise<Imp>;

  // the imp without them, for a caller who may no longer see what those parts say of it
  readonly readPlain: (imp: ImpRecord) => Promise<Imp>;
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
        .with('out-of-sight', () => views.readPlain(removed.imp))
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
    .with({ ev: P.union('GovernorDecision', 'AgentExec') }, (named) => {
      const { impId, imp: _, ...written } = named;

      return Promise.resolve({ ...written, ...(impId !== null && { impId }), ...envelope });
    })
    .exhaustive();
}
