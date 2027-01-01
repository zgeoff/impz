import type { PublicPart } from '@impz/api/public';
import type { SlotLease } from '../../drivers/network/slot-lease';
import type { Refused } from '../../tables/refused';

export interface StartTarget {
  readonly id: string;
  readonly name: string;
}

export interface StartedGuest extends StartTarget {
  readonly vmId: string;
}

// The fixed points where a part takes part in a start and in the end of a slot. Each gets no turn,
// has 10 s, and may be asked again. A hook that throws counts as one that ran out of time.
export interface StartHooks {
  // After the memory is granted and the lease is recorded, and before the guest can send a packet.
  // Silence refuses the start.
  readonly beforeStart?: (imp: StartTarget, signal: AbortSignal) => Promise<Refused | null>;

  // The guest has its own identity, its network is open and the row says running. Silence is logged.
  readonly afterStart?: (guest: StartedGuest, signal: AbortSignal) => Promise<void>;

  // The network device is gone: the imp was removed, or a start replaced its lease. Silence keeps
  // the slot taken.
  readonly afterSlotFreed?: (lease: SlotLease, signal: AbortSignal) => Promise<void>;
}

export interface StartPart {
  readonly name: string;
  readonly hooks?: StartHooks;
  readonly hookCodes?: PublicPart['hookCodes'];
}

export interface StartHookCalls {
  // throws a refusal when a part refuses the start or gives no answer
  readonly requireStart: (imp: StartTarget, cancelled?: AbortSignal) => Promise<void>;
  readonly runAfterStart: (guest: StartedGuest) => Promise<void>;

  // the names of the parts that gave no answer, so the slot is free when there are none
  readonly runAfterSlotFreed: (lease: SlotLease) => Promise<readonly string[]>;
}
