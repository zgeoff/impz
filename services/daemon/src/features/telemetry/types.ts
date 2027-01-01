import type { EventPosition } from '../../core/events/events';
import type { Refused } from '../../core/tables/refused';

// What a VM has used since its start, as the core counts it. A total is null until the core has read
// its counter.
export interface UsageReading {
  readonly cpuMs: number;
  readonly throttledMs: number | null;
  readonly receivedBytes: number | null;
  readonly sentBytes: number | null;
}

// what one VM used between two looks at it
export interface VMUse {
  readonly intervalMs: number;

  // of one core
  readonly cpuPercent: number;
  readonly throttledMs: number;
  readonly receivedBytes: number;
  readonly sentBytes: number;
}

export type PassListener = (uses: readonly VMUse[]) => void;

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
