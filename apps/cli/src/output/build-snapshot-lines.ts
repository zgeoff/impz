import { EVENT_VERSION } from '@impz/api';
import type { EventSnapshot, ImpEvent } from '@impz/api';

export interface SnapshotLine extends Omit<Extract<ImpEvent, { ev: 'ImpAdded' }>, 'reason'> {
  readonly reason: 'snapshot';
}

// `impz events` opens with every imp, each as a line in the shape of the events that follow
export function buildSnapshotLines(snapshot: Readonly<EventSnapshot>, at: Date): SnapshotLine[] {
  return snapshot.imps.map((imp) => ({
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at,
    seq: snapshot.position.after,
    logId: snapshot.position.logId,
    ev: 'ImpAdded',
    reason: 'snapshot',
    imp,
  }));
}
