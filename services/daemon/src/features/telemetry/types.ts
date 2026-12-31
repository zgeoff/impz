import type { EventPosition } from '../../core/events/events';
import type { Refused } from '../../core/tables/refused';

export interface ExportedEvent {
  readonly kind: string;
  readonly atMs: number;
  readonly imp: { readonly name: string } | null;
  readonly body: unknown;
}

export interface ExportedLog {
  // null gives no events and the end of the log
  readonly read: (
    after: EventPosition | null,
    limit: number,
  ) => Promise<
    { readonly events: readonly ExportedEvent[]; readonly next: EventPosition } | Refused
  >;

  // says only that there is more to read
  readonly follow: (listener: () => void) => () => void;
}
