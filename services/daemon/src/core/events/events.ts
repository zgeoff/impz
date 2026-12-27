import type { Refused } from '../tables/refused';
import type { ImpID, Json, Trx } from '../tables/types';
import type { Imp } from '../write-imp/imp';

// a place in the one log; another log, or one cut past it, has no such place
export type EventPosition = string & { readonly eventPosition: true };

export interface NewEvent {
  readonly kind: string;
  readonly impID: ImpID | null;
  readonly body: Json;
}

export interface StoredEvent {
  readonly position: EventPosition;
  readonly atMs: number;

  // one of the core's own kinds, or the word of the feature that wrote it
  readonly kind: string;

  // the imp as the event left it, for whoever decides who may see the event; null when it is gone
  readonly imp: Imp | null;

  // the imp before it, for the core's own events; null when there was none
  readonly was: Imp | null;
  readonly body: Json;
}

export interface EventPage {
  readonly events: readonly StoredEvent[];
  readonly next: EventPosition;
}

export interface Events {
  readonly append: (trx: Trx, event: NewEvent) => Promise<void>;

  // What came after a position, and where to go on. null gives no events and the end of the log.
  // Refused when the log no longer reaches back that far.
  readonly read: (
    after: EventPosition | null,
    limit: number,
    trx?: Trx,
  ) => Promise<EventPage | Refused>;

  // says only that there is more to read
  readonly follow: (listener: () => void) => () => void;
}
