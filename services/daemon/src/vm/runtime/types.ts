import type * as z from 'zod';
import type { SlotLease } from '../../platform/db/slot-lease';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { HugePages } from '../backends/firecracker/firecracker-client';
import type { Fallback, MemoryIdentity } from '../imps-contract/types';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { ForcedSleepParamsSchema, OptionalSleepHow } from './sleep-params';
import type { RunningVm, VmPlacement } from './vm-runtime';
import type { GuestClaim } from './wake-params';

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

export type WakeOutcome =
  | { readonly kind: 'restored'; readonly vm: RunningVm }
  | { readonly kind: 'booted'; readonly vm: RunningVm; readonly fallback: Fallback };

// What admission says to a wake that asks for its RAM.
export type WakeAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'no-room'; readonly detail: string };

interface WakeMemoryFiles {
  // null for a boot template's files, which no `sleep` tag names
  readonly artifactId: string | null;
  readonly vmstate: string;
  readonly memFile: string;
}

export interface BootParent {
  readonly operationId: string;
  readonly step: string;
}

// A wake of one imp's sleep memory. The runtime decides every fallback: the callbacks hold what
// only the caller can do, at the point in the wake that each names.
export interface WakeRequest extends VmPlacement {
  readonly vmId: string;
  readonly parent?: BootParent;
  readonly readOnlyFiles: readonly string[];

  // 2M restores through a page handler, None restores a 2 MiB snapshot on the host's pages, and a
  // request without it restores on the page size the snapshot recorded
  readonly hugePages?: HugePages;

  // the memory to restore; undefined has nothing to restore, so the wake is a fallback with code
  // 'none'
  readonly memory: MemoryIdentity | undefined;

  // the artifact and the files of the memory to restore: the step that resumes the guest takes the
  // artifact's `sleep` tag away, so no wake loads it again
  readonly memoryFiles: WakeMemoryFiles | undefined;
  readonly onUnusableMemory: 'boot' | 'fail';

  // the version the agent of the restored guest must answer with; another one is another guest
  readonly expectedAgentVersion: string | undefined;

  // the identity that the guest takes once it runs, or null to keep the one in its memory. With a
  // claim, `setUpLease` returns a `claiming` lease, which the claim step opens; without one, an
  // `open` lease. Any other pair is refused before the wake queues.
  readonly claim: GuestClaim | null;

  // set for the memory of a memory fork, which names the source's disk
  readonly fork?: { readonly sourceDiskPath: string } | null;

  // set for memory that arrived from a peer, which the load points at the imp's own socket
  readonly isVsockOverridden?: boolean;

  // Set for a boot template's restore, whose claim is a template claim: the jail's placeholder
  // drive, and the size of the imp's disk once the caller has made it. It checks no memory
  // identity and no agent version, because the template's key hashes what they cover.
  readonly template?: {
    readonly placeholderPath: string;
    readonly diskReady: Promise<number>;
    readonly replacedVM?: string;
  } | null;

  readonly admission?: WakeAdmission;

  // runs once the wake is admitted, before its operation queues: it makes the imp's slot ready and
  // returns the lease that the wake's VM attaches to, which the steps read again by its ID. A
  // failure is a failed load like any other, so a wake with no memory to restore never calls it.
  readonly setUpLease: () => Promise<SlotLease>;

  // boots the guest fresh once the wake has given up on its memory, and the runtime has settled what
  // becomes of that memory; the caller holds the imp it boots, and a boot may start from a template,
  // whose folders sit above this one
  readonly bootFresh: (fallback: Fallback, vmID?: string) => Promise<RunningVm>;
}

// What a wake's steps ask of impd, by imp ID, so a wake that a restart cut finishes without the
// closures of the process that queued it.
export interface WakeDependencies {
  readonly probeBootTemplate: (impID: string, vmID: string) => Promise<boolean>;
  readonly probeVmHeld: (impID: string) => Promise<boolean>;

  // whether the governor holds a grant for the VM, which it alone knows
  readonly hasGrant: (vmID: string) => boolean;

  // ends the grant of a start that was undone, once its VM is known to be gone
  readonly releaseGrant: (impID: string, vmID: string) => Promise<void>;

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

  // Asks every part of impd again whether the imp may start, before its guest can send. A refusal
  // throws.
  readonly requireStart: (impId: string, signal: AbortSignal) => Promise<void>;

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

  // whether the imp still has sleep memory that no guest resumed from
  readonly probeMemoryKept: (impId: string) => Promise<boolean>;

  // lets go of the imp's hold on the memory that a wake took, so retention takes what no tag names
  readonly releaseMemory: (impId: string) => Promise<void>;

  // takes the memory off the imp's `sleep` tag, for a guest about to resume from it
  readonly spendMemory: (impId: string, artifactId: string) => Promise<void>;

  // marks the memory as used in a file beside it, which a restore of an older database keeps
  readonly writeMemoryUsed: (memFile: string, artifactId: string) => Promise<void>;

  // puts the memory back on the imp's `sleep` tag, for a resume that never ran the guest
  readonly restoreMemory: (impId: string, artifactId: string) => Promise<void>;
}

interface AdmitImpOptions {
  readonly hugePages: HugePages | null;

  // The exact VM stored by a cut wake, capture or sleep.
  readonly handle: VmHandle;
  readonly isBeforeLaunch?: true;
  readonly signal?: AbortSignal;
}
