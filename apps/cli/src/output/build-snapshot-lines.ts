import { EVENT_VERSION } from '@impz/api';
import type { EventSnapshot, ImpEvent } from '@impz/api';

export interface SnapshotLine extends Omit<Extract<ImpEvent, { ev: 'ImpAdded' }>, 'reason'> {
  readonly reason: 'snapshot';
}

// the shape of an event, so a script that reads `impz events` parses every line the same way
export function buildSnapshotLines(snapshot: Readonly<EventSnapshot>, at: Date): SnapshotLine[] {
  return snapshot.imps.map((imp) => ({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at,
    seq: snapshot.position.after,
    logID: snapshot.position.logID,
    ev: 'ImpAdded',
    reason: 'snapshot',
    imp,
  }));
}
