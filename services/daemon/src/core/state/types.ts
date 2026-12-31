import type { ColdBootCause, ImpChangeReason, ImpEventDetail, ImpState } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { TransitionVia } from './require-transition';

// a caller's rows that commit in the same transaction as a fact
export type WriteWithFact = (trx: ImpTransaction, at: number) => Promise<void>;

export type FollowImpRows = (before: ImpRecord | null, after: ImpRecord | null) => void;

interface Sleeping {
  readonly kind: 'sleeping';
  readonly how?: never;
  readonly fault?: KernelFault | null;
  readonly unexpected?: boolean;

  // null for a new imp that starts asleep from saved memory, before it has had a VM
  readonly vmID: string | null;
  readonly sleptAt: Date;
  readonly detail: ImpEventDetail;
}

// the guest of a sleeping imp runs again from its saved memory
interface Woke {
  readonly kind: 'running';
  readonly how: 'woke';
  readonly vmID: string;
  readonly firecrackerVersion: string;
  readonly detail: ImpEventDetail;
}

// The guest of a sleeping imp may write to its disk from now on, so the memory that it resumes
// from never wakes again.
interface MemorySpent {
  readonly kind: 'memory-spent';
}

interface Stopped {
  readonly kind: 'stopped';
  readonly how?: never;
  readonly trigger?: string;
  readonly error?: string;
  readonly oom?: boolean;
  readonly fault?: KernelFault | null;
  readonly unexpected?: boolean;
}

// impd found the VM of a running imp gone
interface VMGone {
  readonly how: 'vm-gone';
  readonly oom: boolean;
  readonly fault: KernelFault | null;
}

// A wake of a sleeping imp ended with no guest. The ID is the wake's VM, which is gone, or null
// when there was none.
export interface WakeEnded {
  readonly vmID: string | null;
  readonly unexpected?: boolean;

  // why the wake failed; without it, impd found the imp like this
  readonly trigger?: string;
  readonly fault: KernelFault | null;
}

export interface FaultWatch {
  readonly readFlag: () => 'set' | 'clear' | 'unknown';
  readonly readCurrentBootId: () => string | null;
}

export interface KernelFault {
  readonly bootID: string | null;
  readonly owners: ReadonlySet<string> | null;
  readonly seenAt: number;
  readonly vmOrder?: ReadonlyMap<string, 'before' | 'after'>;
}

// a VM that the row never named may have written to the disk
interface DiskWritten {
  readonly kind: 'disk-written';
}

export type ObservedImpFact =
  | DiskWritten
  | { readonly kind: 'disk-made'; readonly diskBytes: number; readonly isGrowPending: boolean }
  | { readonly kind: 'disk-grown' | 'disk-measured'; readonly diskBytes: number }
  | { readonly kind: 'disk-fitted'; readonly vmID: string | null; readonly pending?: boolean }
  | {
      readonly kind: 'running';
      readonly how: 'booted';
      readonly vmID: string;
      readonly bootID: string | null;
      readonly cause: ColdBootCause;
      readonly identityReset: boolean;
      readonly firecrackerVersion: string;
      readonly detail: ImpEventDetail;
    }
  | {
      // the guest that an earlier impd left goes on; the version is set when the row had none
      readonly kind: 'running';
      readonly how: 'adopted';
      readonly vmID: string | null;
      readonly firecrackerVersion?: string;
    }
  | {
      readonly kind: 'survivor-exited';
      readonly vmID: string;
      readonly fault?: KernelFault | null;
      readonly unexpected?: boolean;
    }
  | {
      readonly kind: 'failed';
      readonly error: string;
      readonly survivor?: string | null;
      readonly endedVM?: string;
      readonly replacedVM?: string;
      readonly fault?: KernelFault | null;
      readonly unexpected?: boolean;
    }
  | Stopped
  | {
      readonly kind: 'disk-swapped';
      readonly durationMs: number;
      readonly steps: Readonly<Record<string, number>>;
      readonly checkpointId: string;
      readonly diskBytes: number;
      readonly needsNewIdentity: boolean;
    };

// What became of an imp's VM or saved memory while no stop, sleep or boot of the imp ran
export type FoundImpFact =
  | MemorySpent
  | (VMGone & { readonly kind: 'stopped'; readonly awakeUntil: Date })

  // the VM died after its sleep saved the memory
  | (VMGone & { readonly kind: 'sleeping'; readonly sleptAt: Date })
  | (WakeEnded & { readonly kind: 'stopped'; readonly how: 'memory-gone' })
  | (WakeEnded & { readonly kind: 'sleeping'; readonly how: 'memory-kept' })

  // the memory of a wake whose guest never ran is the imp's to wake from again
  | { readonly kind: 'sleeping'; readonly how: 'memory-back' };

export type ImpFact =
  | Sleeping
  | Woke
  | MemorySpent
  | { readonly kind: 'received'; readonly isWarm: boolean; readonly committedAt: number }
  | ((FoundImpFact | ObservedImpFact) & {
      readonly expected: Pick<ImpRecord, 'state' | 'vmId'>;
    });

export interface ImpStateChange {
  readonly vmId?: string | null;
  readonly reason: ImpChangeReason | null;
  readonly disk?: { readonly bytes: number; readonly pending: boolean };
  readonly detail?: ImpEventDetail;
  readonly state: ImpState;
  readonly error?: string | null;

  readonly hasOopsHold?: boolean;
  readonly oopsBootId?: string | null;
  readonly sleptAt?: Date | null;
  readonly firecrackerVersion?: string | null;

  readonly countsWake?: boolean;

  readonly awakeUntil?: Date;

  readonly nextBootCause?: Extract<ColdBootCause, 'recovery' | 'wake_fallback' | 'restore'> | null;

  // the kind of action that makes an edge legal, when the state change is not an ordinary one
  readonly via?: TransitionVia;
}
