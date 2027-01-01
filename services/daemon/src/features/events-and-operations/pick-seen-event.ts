import { match } from 'ts-pattern';
import type { EventPlace, LoggedChange, LoggedEvent, LoggedImp, LoggedPartEvent } from './types';

export type SeenEvent =
  | (EventPlace & {
      readonly ev: 'ImpAdded';
      readonly reason: 'created' | 'appeared';
      readonly imp: LoggedImp;
    })
  | (EventPlace & {
      readonly ev: 'ImpRemoved';
      readonly cause: 'removed' | 'out-of-sight';
      readonly imp: LoggedImp;
    })
  | LoggedChange
  | LoggedPartEvent;

interface EventSight {
  readonly isImpSeen: (imp: LoggedImp) => boolean;

  // an event with no imp shows only to a caller who may manage the host
  readonly isHostManager: () => boolean;
}

// Judges a change on the imp before it and on the imp after it, so a caller hears of an imp that
// leaves its sight and of one that comes into it. Null for an event the caller may not see.
export function pickSeenEvent(event: Readonly<LoggedEvent>, sight: EventSight): SeenEvent | null {
  return match(event)
    .returnType<SeenEvent | null>()
    .with({ ev: 'ImpAdded' }, (added) =>
      sight.isImpSeen(added.imp) ? { ...added, reason: 'created' } : null,
    )
    .with({ ev: 'ImpChanged' }, (changed) => pickSeenChange(changed, sight))
    .with({ ev: 'ImpRemoved' }, (removed) =>
      sight.isImpSeen(removed.imp) ? { ...removed, cause: 'removed' } : null,
    )
    .with({ ev: 'PartEvent' }, (written) => {
      const isSeen = written.imp === null ? sight.isHostManager() : sight.isImpSeen(written.imp);

      return isSeen ? written : null;
    })
    .exhaustive();
}

function pickSeenChange(changed: LoggedChange, sight: EventSight): SeenEvent | null {
  const place = { seq: changed.seq, at: changed.at };
  const before = changed.was ?? changed.imp;

  return match({ had: sight.isImpSeen(before), has: sight.isImpSeen(changed.imp) })
    .returnType<SeenEvent | null>()
    .with({ had: true, has: true }, () => changed)
    .with({ had: false, has: true }, () => ({
      ...place,
      ev: 'ImpAdded',
      reason: 'appeared',
      imp: changed.imp,
    }))
    .with({ had: true, has: false }, () => ({
      ...place,
      ev: 'ImpRemoved',
      cause: 'out-of-sight',
      imp: before,
    }))
    .with({ had: false, has: false }, () => null)
    .exhaustive();
}
