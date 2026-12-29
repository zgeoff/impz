import { EVENT_VERSION } from '@impz/api';
import type { Imp, ImpEvent } from '@impz/api';
import { P, match } from 'ts-pattern';
import { toApiCheckpoint } from '../../platform/db/checkpoint-record';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';

// the imp is presented as the stream reads the event, so its live fields, such as RAM in use,
// are those of the read
export function readApiEvent(
  event: Readonly<LoggedImpEvent>,
  toApi: (imp: ImpRecord) => Promise<Imp>,
  logId: string,
): Promise<ImpEvent> {
  // oxlint-disable-next-line id-length -- `v` is the event format's version field
  const envelope = { v: EVENT_VERSION, at: event.at, seq: event.seq, logId } as const;

  return match(event)
    .returnType<Promise<ImpEvent>>()
    .with({ ev: 'ImpAdded' }, async (added) => ({
      ...envelope,
      ev: 'ImpAdded',
      reason: 'created',
      imp: await toApi(added.imp),
    }))
    .with({ ev: 'ImpChanged' }, async (changed) => {
      const visibility = changed.claimVisibility;

      if (visibility !== undefined) {
        return visibility.before === null
          ? { ...envelope, ev: 'ImpAdded', reason: 'created', imp: await toApi(changed.imp) }
          : { ...envelope, ev: 'ImpRemoved', imp: await toApi(visibility.before) };
      }

      return {
        ...envelope,
        ev: 'ImpChanged',
        reason: changed.reason,
        imp: await toApi(changed.imp),
        ...(changed.detail !== undefined && { detail: changed.detail }),
      };
    })
    .with({ ev: 'ImpRemoved' }, async (removed) => ({
      ...envelope,
      ev: 'ImpRemoved',
      imp: await toApi(removed.imp),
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
      const { impId, ...written } = named;

      return Promise.resolve({ ...written, ...(impId !== null && { impId }), ...envelope });
    })
    .exhaustive();
}
