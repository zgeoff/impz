import type { ImpAttributes } from '@impz/api';
import type { VmHandle } from '../drivers/vm/vm-handle';
import type { ProtectedImp } from './build-budget-refusal';
import type { UsageTotals } from './build-usage-totals';
import type { AdmissionRequest } from './memory-admission';
import type { Shortfall } from './pick-shortfall';

// the RAM the budget keeps for the imps whose names match a pattern
export interface PriorityRam {
  readonly mib: number;
  readonly patterns: readonly string[];

  // the part of mib kept in the budget less the huge page pool; unset keeps all of mib there too
  readonly ordinaryMib?: number;
}

export interface HostMemoryConfig {
  readonly ramBudgetMib: number;
  readonly priorityRam: PriorityRam | null;

  // how long an elastic guest could give back a step before impd unplugs it
  readonly memoryShrinkAfterMs: number;

  // the swap-in rate, in MiB a second, above which an elastic guest grows a step; 0 turns it off
  readonly memorySwapInMibPerS: number;

  // an elastic imp's cold boot asks the host for transparent huge pages
  readonly isElasticTransparentHugePages: boolean;

  // an elastic imp's cold boot takes the 2 MiB pool
  readonly isElasticPoolPages: boolean;
}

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
