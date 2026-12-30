import type { ImpAttributes } from '@impz/api';
import type { AdmissionRequest } from '../../vm/imps-contract/memory-admission';
import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { UsageTotals } from './build-usage-totals';
import type { Shortfall } from './pick-shortfall';

export interface AwakeImp {
  readonly id: string;
  readonly name: string;

  // what decide() reads to say who may see the imp
  readonly attributes: ImpAttributes;
  readonly handle: VmHandle;

  // The unrecorded processes on the imp's socket. While the VM has no charge of its own, a charge
  // under one of these IDs is the VM's.
  readonly temporaryIDs?: readonly string[];

  // A sleep skips an imp that a feature has claimed. During removal the host may lose a reading
  // before it can prove that the VM stopped.
  readonly isSleepable?: boolean;
  readonly isSurvivor?: boolean;
  readonly unmeasuredMib?: number | undefined;
  readonly lastActiveAt: number;
  readonly holdUntil: number | null;

  // the memory of a guest on 2 MiB pages, all of which it may take from the pool
  readonly hugePagesMib: number;
}

type WhenShort = 'giveUp' | 'sleepAll' | 'checkOnly';

export interface MakeRoomOptions {
  readonly signal?: AbortSignal | undefined;
  readonly excludeId: string | null;
  readonly reason: string;
  readonly whenShort: WhenShort;
  readonly findShortfall: (usage: UsageTotals) => Shortfall;
  readonly protectedId?: string | null;

  // a priority imp asleep leaves its RAM kept all the same, so sleeping it frees nothing for others
  readonly sparesPriority: boolean;
}

export interface RoomOutcome {
  readonly hasTime: () => boolean;
  readonly fits: boolean;
  readonly slept: number;
  readonly diskFull: boolean;
  readonly missingMib: number;
  readonly effectiveMib: number;
  readonly protected: readonly ProtectedImp[];
}

export interface RamUsage {
  readonly usedMib: number;
  readonly reservedMib: number;
  readonly headroomMib: number;
  readonly priorityKeptMib: number;
}

export type FitRequest = Pick<
  AdmissionRequest,
  'priorityName' | 'reserveMib' | 'memoryMib' | 'hugePagesMib' | 'elasticPoolMib'
>;

export type MemoryFit = 'now' | 'after-sleep';

export interface LiveReservation {
  readonly id: string;
  readonly mib: number;
  readonly isPriority: boolean;

  // an admitted guest on 2 MiB pages, whose memory sits in the pool
  readonly isOnPool: boolean;
}
