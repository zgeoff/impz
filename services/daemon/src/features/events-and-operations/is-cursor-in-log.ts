import type { EventCursor } from '@impz/api';

interface LogPosition {
  readonly head: number;
  readonly logID: string;
}

// A cursor past the head comes from another log, such as one from before a restore; a cursor the
// log pruned past shows only on the first read.
export function isCursorInLog(cursor: Readonly<EventCursor>, log: LogPosition): boolean {
  const isOtherLog = cursor.logID !== undefined && cursor.logID !== log.logID;

  return !isOtherLog && cursor.after <= log.head;
}
