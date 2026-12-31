import type * as z from 'zod';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { ForcedSleepParamsSchema, OptionalSleepHow } from './sleep-params';

export type ForcedSleepParams = z.infer<typeof ForcedSleepParamsSchema>;

export interface ForcedSleepRequest {
  readonly notice: ForcedSleepParams['notice'];
  readonly principal: string;
  readonly check: (trx: ImpTransaction) => Promise<void>;
}

export type PrepareSleepRows = (
  impId: string,
  how: OptionalSleepHow | 'forced',
  required?: readonly string[],
) => Promise<(trx: ImpTransaction) => Promise<void>>;

export interface BootParent {
  readonly operationId: string;
  readonly step: string;
}

// What the steps of a start, a sleep and a capture ask of impd, by imp ID, so work that a restart
// cut finishes without the closures of the process that queued it.
export interface WakeDependencies {
  readonly probeBootTemplate: (impID: string, vmID: string) => Promise<boolean>;
  readonly probeVmHeld: (impID: string) => Promise<boolean>;

  // whether the governor holds a grant for the VM, which it alone knows
  readonly hasGrant: (vmID: string) => boolean;

  // throws for a VM with no grant
  readonly recordVmLaunch: (impID: string, vmID: string) => void;
  readonly writeVmEnd: (
    end: Readonly<{
      impID: string;
      vmID: string;
      kind: 'boot' | 'wake' | 'sleep' | 'capture';
      how: 'lost' | 'stopped';
      recovered: boolean;
      startedAtMs?: number;
      replacedVM?: string;

      // the start is about to launch another VM under this ID, so a grant it holds stays
      isRelaunching?: true;
    }>,
  ) => Promise<boolean>;
  readonly sampleKernelFault: () => void;
  readonly readKernelFault: (recovered?: boolean) => {
    readonly owners: ReadonlySet<string> | null;
    readonly seenAt: number;
    readonly vmOrder?: ReadonlyMap<string, 'before' | 'after'>;
    readonly bootID: string | null;
  } | null;

  // asks admission for the RAM that the resume gives the guest; an imp that is admitted already
  // stays admitted. A refusal throws.
  readonly admitImp: (impId: string, options: AdmitImpOptions) => Promise<void>;

  // charges an elastic imp on the pool for all that a Full snapshot of it can read; a refusal throws
  readonly commitSnapshotPool: (impId: string, vmID: string) => Promise<void>;

  // the page type recorded for the imp's running VM, or null where none is recorded
  readonly readHugePages: (impId: string) => HugePages | null;

  // lets the memory limit of the imp's cgroup hold what the guest held plugged: the given size, or
  // the one in the imp's snapshot meta when none is given
  readonly limitGuestMemory: (
    impId: string,
    vmID: string,
    pluggedMib?: number,
    isStart?: boolean,
  ) => Promise<void>;

  // the count of processes that the memory limit of the imp's cgroup killed, or null when unread
  readonly readOomKills: (impId: string) => number | null;

  // whether the imp's row says that this VM is the guest of a running imp, which a sleep's undo
  // resumes only for: an imp in error keeps its VM paused, so no guest writes the disk
  readonly probeRunningVm: (impId: string, vmId: string) => Promise<boolean>;

  // ends the imp as stopped with the out-of-memory error, for a sleep that a restart cut and that
  // found its VM killed by the memory limit; the imp's row must still name the VM
  readonly stopOomKilledImp: (impId: string, vmId: string) => Promise<void>;
}

interface AdmitImpOptions {
  readonly hugePages: HugePages | null;

  // The exact VM stored by a cut wake, capture or sleep.
  readonly handle: VmHandle;
  readonly isBeforeLaunch?: true;
  readonly signal?: AbortSignal;
}
