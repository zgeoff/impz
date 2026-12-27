import type { Claim } from '@impz/daemon/host/core/claim';
import type { Imp, ImpChange, ImpSize, WritableImp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Connection, FilesID, SlotLease, Trx } from '@impz/daemon/host/core/types';
import type { Hold, SavedFiles } from './files';

export interface Guest {
  readonly imp: Imp;
  readonly vmID: string;
  readonly lease: SlotLease;
  readonly dial: () => Promise<Connection>;
}

export interface OpenGuest extends Guest {
  // null when the imp ran already
  readonly wokeMs: number | null;

  // lets the count go, once
  readonly end: () => void;
}

// ifUnused: refused while a use is open, before Imp.awakeUntilMs, or by any feature's beforeStop.
// asked: any feature's beforeStop may refuse. forced: nobody may.
export type StopHow = 'ifUnused' | 'asked' | 'forced';

export interface StopRequest {
  readonly how: StopHow;
  readonly why: string;
}

export interface VmStop extends StopRequest {
  readonly isGraceful: boolean;
}

export interface CaptureRequest {
  readonly kind: string;
  readonly hold: Hold;

  // synced: wakes a sleeping imp, and is refused when the freeze ended before the copy did.
  // best-effort: never wakes, copies in any case, and says how good the copy is.
  readonly disk: 'synced' | 'best-effort';

  // The guest pauses for both, so the pair belongs together. "for-another-imp" is refused before the
  // pause when no other imp could wake with the memory.
  readonly hasMemory?: boolean | 'for-another-imp';
}

export interface Captured {
  readonly files: SavedFiles;
  readonly isSynced: boolean;
}

export interface ColdStart {
  // the reason, for the imp's "coldBoots"
  readonly cold: string;
}

// One imp, held by this caller alone. It ends with the callback, and a call after that throws. While
// stored work of the imp is parked, each call here but "remove" answers PARKED.
export interface Held {
  // the imp as the last call on this hold left it
  readonly imp: Imp;

  // The PARKED refusal for work that writes through the turn without calling a method on it.
  readonly parked: Refused | null;

  // returns at once when it runs; "cold" stops a running one first and boots it fresh
  readonly start: (options?: ColdStart) => Promise<Guest | Refused>;
  readonly sleep: (request: StopRequest) => Promise<Imp | Refused>;

  // Also for an imp in "error" whose VM would not die: it tries again to end that VM.
  readonly stop: (request: VmStop) => Promise<Imp | Refused>;
  readonly capture: (request: CaptureRequest) => Promise<Captured | Refused>;

  // Puts the files in place of the disk, and leaves the imp running if it ran or slept. When the
  // boot after it fails, the restore has still happened: the answer is the imp, in "error". Files that
  // are gone answer FILES_MISSING before the guest is touched.
  readonly restore: (files: FilesID) => Promise<Imp | Refused>;

  // What the VM is made of. The disk only grows, in any state. The rest needs a stopped imp. "also"
  // is what writeImp would change, in the same commit.
  readonly resize: (size: ImpSize, also?: ImpChange) => Promise<Imp | Refused>;

  // Only a held imp can be claimed, so no boot is under way when the claim lands. The new claim
  // limits this hold and replaces every earlier proof for this imp.
  readonly claim: (trx: Trx, claim: Claim) => Promise<WritableImp | Refused>;

  // the VM, the slot, the disk and at last the row; safe to repeat
  readonly remove: () => Promise<Refused | null>;
}
