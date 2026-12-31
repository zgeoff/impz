import type { Operation, OperationDefinition, OperationRunner } from '@impz/durable';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { GuestClaim, WakeParams } from '../../../vm/runtime/wake-params';
import type {
  HugePages,
  MemoryIdentity,
  PageHandlerStats,
  RunningVm,
  UnusableMemory,
  VmPlacement,
} from '../../drivers/vm/types';
import type { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import type { ReadLease } from '../leases/read-step-lease';
import type { BootParent, LaunchCalls, WakeDependencies, WakeVMs } from '../vms/types';

export interface Fallback {
  readonly reason: UnusableMemory;
  readonly atMs: number;

  // the sleep memory is still on disk after the fallback
  readonly isMemoryKept: boolean;
}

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

// A wake of one imp's sleep memory, or the restore of a boot template. The callbacks hold what only
// the caller can do, at the point in the wake that each names.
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

  // The identity that the guest takes once it runs, or null to keep the one in its memory. A wake
  // with a claim needs a lease that is still claiming, which its last step opens, and a wake without
  // one needs an open lease. Any other pair is refused before the wake queues.
  readonly claim: GuestClaim | null;

  // set for the memory of a memory fork, which names the source's disk
  readonly fork?: { readonly sourceDiskPath: string } | null;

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

  // boots the guest fresh once the wake has given up on its memory, and settled what becomes of
  // that memory; the caller holds the imp it boots, and a boot may start from a template
  readonly bootFresh: (fallback: Fallback, vmID?: string) => Promise<RunningVm>;
}

// What a wake's steps ask of the rest of impd, by imp ID, so a wake that a restart cut finishes
// without the closures of the process that queued it.
export interface LoadCalls extends Pick<
  WakeDependencies,
  'admitImp' | 'hasGrant' | 'readOomKills' | 'releaseGrant'
> {
  // Asks every part of impd again whether the imp may start, before its guest can send. A refusal
  // throws.
  readonly requireStart: (impId: string, signal: AbortSignal) => Promise<void>;

  // whether the imp still has sleep memory that no guest resumed from
  readonly probeMemoryKept: (impId: string) => Promise<boolean>;

  // lets go of the imp's hold on the memory that a wake took, so retention takes what no tag names
  readonly releaseMemory: (impId: string) => Promise<void>;

  // takes the memory off the imp's `sleep` tag, for a guest about to resume from it
  readonly spendMemory: (impId: string, artifactId: string) => Promise<void>;

  // marks the memory as used in a file beside it, which a restore of an older database keeps
  readonly writeMemoryUsed: (memFile: string, artifactId: string) => Promise<void>;

  // whether the memory has that mark, whatever the database says
  readonly probeMemoryUsed: (artifactId: string) => Promise<boolean>;

  // puts the memory back on the imp's `sleep` tag, for a resume that never ran the guest
  readonly restoreMemory: (impId: string, artifactId: string) => Promise<void>;
}

export interface WakeOperationDeps {
  // the calls on the VM, whose runtime is built after this operation
  readonly findVMs: () => WakeVMs;

  // what the steps ask of the imp service, which is built after the VM runtime
  readonly findCalls: () => LoadCalls;
  readonly now: () => number;

  // the lease that a step attaches its VM to, by its ID, or by slot for a wake that an older impd
  // stored
  readonly readLease: ReadLease;

  // opens the lease that the claim step found, once the guest has its new identity
  readonly openLease: (lease: SlotLease) => Promise<void>;

  // shuts the lease again, for a claim that opened it and then failed
  readonly closeLease: (lease: SlotLease) => Promise<void>;

  // reads the operation that a step belongs to, for what an earlier step left in its undo record
  readonly readOperation: (id: string) => Promise<Operation | null>;

  // resolves with the size of the imp's disk once it exists, for a boot template's restore, whose
  // caller makes the disk while the VM launches; throws when no disk is pending, as after a restart
  readonly awaitDisk: (impId: string) => Promise<number>;

  // whether a disk is pending, which a boot template's restore checks before it launches
  readonly isDiskPending: (impId: string) => boolean;
}

// what the code that runs a wake is given
export interface LoadContext extends Pick<WakeOperationDeps, 'now' | 'readOperation'> {
  readonly findCalls: () => LoadCalls & LaunchCalls;

  // the operation runner, which is built after the loads
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly operation: WakeOperation;
  readonly findVMs: () => WakeVMs;

  // The size of each imp's disk, still being made, that a template restore's claim step waits for,
  // by imp ID. None is pending after a restart, which fails a restore that it cut.
  readonly pendingDisks: Map<string, Promise<number>>;
}

interface WakeRun {
  readonly timings: Readonly<Record<string, number>>;
  readonly pageHandler: PageHandlerStats | undefined;
}

export interface WakeOperation {
  readonly definition: OperationDefinition<WakeParams, ImpTransaction>;

  // the wake whose guest takes a new identity: the same steps, then the claim
  readonly claimDefinition: OperationDefinition<WakeParams, ImpTransaction>;

  // the restore of a boot template into a new imp, whose caller commits the imp's row
  readonly templateDefinition: OperationDefinition<WakeParams, ImpTransaction>;

  // what the wake that ran in this process measured, by operation
  readonly readRun: (operationId: string) => WakeRun;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a wake that a restart cut has neither, and its row says what happened
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;
  readonly removeRecords: (operationId: string) => void;

  // stops the processes of a VM that a run which threw left behind, and keeps the survivor when the
  // stop fails
  readonly removeVM: (operationId: string, vmID: string) => Promise<void>;

  // Shuts the lease that a claim opened, and stops the VM when it cannot: a guest never runs on an
  // open ruleset that the undo could not close.
  readonly undoClaim: (ctx: ClaimUndo) => Promise<void>;
}

interface ClaimUndo {
  readonly operationId: string;
  readonly params: WakeParams;
}

// Loads a saved memory into a new VM: an imp's own when it wakes, or a boot template's.
export interface MemoryLoads {
  readonly definitions: readonly WakeOperation['definition'][];

  // Restores the memory, or decides what its failure becomes: a fresh boot when the request allows
  // one, otherwise a failure that says the memory is unusable. A wake fails without a fallback when
  // a process of the failed wake survives.
  readonly wakeVM: (request: WakeRequest) => Promise<WakeOutcome>;

  // why the memory cannot load on this host, before the wake asks for anything
  readonly readRefusal: (request: WakeRequest) => UnusableMemory | null;
}
