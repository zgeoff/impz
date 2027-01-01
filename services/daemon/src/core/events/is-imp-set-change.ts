import { P, match } from 'ts-pattern';
import type { ImpLogEntry } from '../../platform/db/imp-log-entry';

// An update counts only when it gives the imp another host label, which the listeners key on.
// Ports and grants follow the logged event, never its API form, so a failure to present an
// imp cannot leave a port open or closed.
export function isImpSetChange(event: Readonly<ImpLogEntry>): boolean {
  return match(event)
    .with({ ev: P.union('ImpAdded', 'ImpRemoved') }, () => true)
    .with(
      { ev: 'ImpChanged' },
      (changed) => changed.reason === 'stopped' || changed.fromHostLabel !== undefined,
    )
    .with(
      {
        ev: P.union(
          'CheckpointAdded',
          'CheckpointRemoved',
          'GovernorDecision',
          'AgentExec',
          'broker.setup-failed',
        ),
      },
      () => false,
    )
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, () => false)
    .exhaustive();
}
