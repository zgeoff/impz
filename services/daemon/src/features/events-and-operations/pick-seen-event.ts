import { P, match } from 'ts-pattern';
import type { LoggedImpEvent } from '../../platform/db/imp-log-entry';
import type { ImpRecord } from '../../platform/db/list-imps';

type LoggedEvent<Kind extends LoggedImpEvent['ev']> = Extract<
  LoggedImpEvent,
  { readonly ev: Kind }
>;

type Place = Pick<LoggedImpEvent, 'seq' | 'at'>;

export type SeenEvent =
  | (Place & {
      readonly ev: 'ImpAdded';
      readonly reason: 'created' | 'appeared';
      readonly imp: ImpRecord;
    })
  | (Place & {
      readonly ev: 'ImpRemoved';
      readonly cause: 'removed' | 'out-of-sight';
      readonly imp: ImpRecord;
    })
  | LoggedEvent<'ImpChanged'>
  | LoggedEvent<'CheckpointAdded' | 'CheckpointRemoved'>
  | LoggedEvent<'GovernorDecision'>
  | LoggedEvent<'AgentExec'>
  | LoggedEvent<'MoveStarted' | 'MoveAborted'>
  | LoggedEvent<'broker.setup-failed'>;

interface Sight {
  readonly isImpSeen: (imp: ImpRecord) => boolean;

  // an event with no imp shows only to a caller who may manage the host
  readonly isHostManager: () => boolean;
}

// Judges a change on the imp before it and on the imp after it, so a caller hears of an imp that
// leaves its sight and of one that comes into it. Null for an event the caller may not see.
export function pickSeenEvent(event: Readonly<LoggedImpEvent>, sight: Sight): SeenEvent | null {
  return match(event)
    .returnType<SeenEvent | null>()
    .with({ ev: 'ImpAdded' }, (added) =>
      sight.isImpSeen(added.imp) ? { ...added, reason: 'created' } : null,
    )
    .with({ ev: 'ImpChanged' }, (changed) => pickSeenChange(changed, sight))
    .with({ ev: 'ImpRemoved' }, (removed) =>
      sight.isImpSeen(removed.imp) ? { ...removed, cause: 'removed' } : null,
    )
    .with(
      {
        ev: P.union(
          'CheckpointAdded',
          'CheckpointRemoved',
          'GovernorDecision',
          'AgentExec',
          'MoveStarted',
          'MoveAborted',
          'broker.setup-failed',
        ),
      },
      (named) => {
        const isSeen = named.imp === undefined ? sight.isHostManager() : sight.isImpSeen(named.imp);

        return isSeen ? named : null;
      },
    )
    .exhaustive();
}

function pickSeenChange(changed: LoggedEvent<'ImpChanged'>, sight: Sight): SeenEvent | null {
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
