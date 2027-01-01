import type { ImpEventLog } from '../../core/events/create-imp-event-log';
import type { ImpLogEntry } from '../../core/events/imp-log-entry';

export type WrittenEvent = ImpLogEntry & { readonly at: number };

// in place of the event log, for a unit that only writes events: it keeps each write in order
export function buildStubEventWriter(): Pick<ImpEventLog, 'write'> & {
  readonly written: readonly WrittenEvent[];
} {
  const written: WrittenEvent[] = [];

  return {
    written,
    write: (entry, at) => {
      written.push({ ...entry, at });

      return Promise.resolve();
    },
  };
}
