import { EVENT_VERSION } from '@impz/api';
import type { ImpEvent } from '@impz/api';
import { match } from 'ts-pattern';
import type { SeenEvent } from './pick-seen-event';

export function readApiEvent(event: Readonly<SeenEvent>, logId: string): Promise<ImpEvent> {
  // oxlint-disable-next-line id-length -- `v` is the event format's version field
  const envelope = { v: EVENT_VERSION, at: event.at, seq: event.seq, logId } as const;

  return match(event)
    .returnType<Promise<ImpEvent>>()
    .with({ ev: 'ImpAdded' }, async (added) => ({
      ...envelope,
      ev: 'ImpAdded',
      reason: added.reason,
      imp: await added.imp.readFull(),
    }))
    .with({ ev: 'ImpChanged' }, async (changed) => ({
      ...envelope,
      ev: 'ImpChanged',
      reason: changed.reason,
      imp: await changed.imp.readFull(),
      ...(changed.detail !== null && { detail: changed.detail }),
    }))
    .with({ ev: 'ImpRemoved' }, async (removed) => ({
      ...envelope,
      ev: 'ImpRemoved',

      // a caller who lost sight of the imp may read nothing of how it is now
      imp: await match(removed.cause)
        .with('removed', () => removed.imp.readFull())
        .with('out-of-sight', () => removed.imp.showThen(event.at.getTime()))
        .exhaustive(),
    }))
    .with({ ev: 'PartEvent' }, (written) => Promise.resolve({ ...written.body, ...envelope }))
    .exhaustive();
}
