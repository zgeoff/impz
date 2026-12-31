import type { ColdBootCause, ImpChangeReason, ImpEventDetail, ImpState } from '@impz/api';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { TransitionVia } from './require-transition';

// a caller's rows that commit in the same transaction as a fact
export type WriteWithFact = (trx: ImpTransaction, at: number) => Promise<void>;

export type FollowImpRows = (before: ImpRecord | null, after: ImpRecord | null) => void;

interface Sleeping {
  readonly kind: 'sleeping';
  readonly fault?: KernelFault | null;
  readonly unexpected?: boolean;

  // null for a new imp that starts asleep from saved memory, before it has had a VM
  readonly vmID: string | null;
  readonly sleptAt: Date;
  readonly detail: ImpEventDetail;
}

interface Running {
  readonly kind: 'running';
  readonly vmID: string;
  readonly firecrackerVersion: string;
  readonly detail: ImpEventDetail;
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

export interface ImpDiskStatus {
  readonly diskBytes: number;
  readonly isDiskGrowPending: boolean;
  readonly storedDiskChangedAtMs: number;
}

export type ObservedImpFact =
  | {
      readonly kind: 'disk-written';
      readonly disk?: Readonly<{
        bytes: number;
        pending: boolean;
        expected: ImpDiskStatus;
      }>;
    }
  | { readonly kind: 'disk-grown' | 'disk-measured'; readonly diskBytes: number }
  | { readonly kind: 'disk-fitted'; readonly vmID: string | null; readonly pending?: boolean }
  | {
      readonly kind: 'booted';
      readonly vmID: string;
      readonly bootID: string | null;
      readonly cause: ColdBootCause;
      readonly identityReset: boolean;
      readonly firecrackerVersion: string;
      readonly detail: ImpEventDetail;
    }
  | { readonly kind: 'adopted'; readonly vmID: string | null; readonly firecrackerVersion?: string }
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
  | {
      readonly kind: 'stopped';
      readonly trigger?: string;
      readonly error?: string;
      readonly oom?: boolean;
      readonly fault?: KernelFault | null;
      readonly unexpected?: boolean;
    }
  | {
      readonly kind: 'lost';
      readonly sleptAt: Date | null;
      readonly awakeUntil: Date;
      readonly oom: boolean;
      readonly fault: KernelFault | null;
    }
  | {
      readonly kind: 'fallback';
      readonly unexpected?: boolean;
      readonly keepMemory?: boolean;
      readonly vmID: string | null;
      readonly trigger?: string;
      readonly fault: KernelFault | null;
    }
  | {
      readonly kind: 'disk-swapped';
      readonly durationMs: number;
      readonly checkpointId: string;
      readonly diskBytes: number;
      readonly needsNewIdentity: boolean;
    };

export type ImpFact =
  | Sleeping
  | Running
  | { readonly kind: 'received'; readonly isWarm: boolean; readonly committedAt: number }
  | (ObservedImpFact & { readonly expected: Pick<ImpRecord, 'state' | 'vmId'> });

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

  readonly nextBootCause?: Extract<ColdBootCause, 'recovery' | 'wake_fallback' | 'restore'>;

  // the kind of action that makes an edge legal, when the state change is not an ordinary one
  readonly via?: TransitionVia;
}
