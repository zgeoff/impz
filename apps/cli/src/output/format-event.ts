import type { ImpEvent } from '@impz/client';
import { P, match } from 'ts-pattern';
import type { SnapshotLine } from './build-snapshot-lines';

// One line: when it happened, what it was, and the imp it names.
export function formatEvent(event: ImpEvent | SnapshotLine): string {
  const what = match(event)
    .with({ ev: P.union('ImpAdded', 'ImpChanged') }, (one) => `${one.imp.name} ${one.imp.state}`)
    .with({ ev: 'ImpRemoved' }, (one) => one.imp.name)
    .with(
      { ev: P.union('CheckpointAdded', 'CheckpointRemoved') },
      (one) => `${one.name} ${one.checkpoint.id}`,
    )
    .with({ ev: 'GovernorDecision' }, (one) => `${one.name} ${one.decision}`)
    .with({ ev: 'AgentExec' }, (one) => `${one.name} ${one.command}`)
    .with({ ev: P.union('MoveStarted', 'MoveAborted') }, (one) => one.name)
    .with({ ev: 'broker.setup-failed' }, (one) => `${one.name} ${one.reason}`)
    .with({ ev: P.union('Reset', 'Position') }, () => '')
    .exhaustive();

  return `${event.at.toISOString()} ${event.ev} ${what}`.trimEnd();
}
