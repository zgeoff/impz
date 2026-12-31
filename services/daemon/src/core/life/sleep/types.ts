import type { Operation, OperationDefinition, OperationRunner } from '@impz/durable';
import type * as z from 'zod';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import type {
  ForcedSleepParamsSchema,
  OptionalSleepHow,
  SleepParams,
} from '../../../vm/runtime/sleep-params';
import type { BootParent, WakeDependencies } from '../../../vm/runtime/types';
import type { VmPlacement, VmSleeps } from '../../../vm/runtime/vm-runtime';
import type { SnapshotMetaJson } from '../../../vm/sleep/snapshot-meta';
import type { ArtifactService } from '../../../vm/storage/artifacts/types';
import type { SnapshotPaths } from '../../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../../vm/storage/storage-backend';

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

// What a sleep that puts the imp to sleep commits in the transaction that marks it asleep
interface SleepCommit {
  // what asked for the sleep, for the event
  readonly trigger: string;

  // how long the sleep was prepared before its first step, for the event
  readonly prepareMs: number;

  // the snapshot meta as JSON, which the sleep stamps with its createdAt and keeps as the meta of
  // the sleep artifact
  readonly meta: Omit<SnapshotMetaJson, 'createdAt'>;
}

export interface SleepPlan extends VmPlacement {
  readonly parent?: BootParent;
  readonly forced?: ForcedSleepRequest | undefined;
  readonly stopHow?: OptionalSleepHow;

  // where a sleep that commits no artifact writes its snapshot
  readonly target?: SnapshotPaths;

  // the sleep artifact that the guest woke from, which the snapshot's diff builds on
  readonly base?: { readonly artifactId: string; readonly storageKey: string };

  // what the guest holds plugged, which the memory limit of its cgroup allows
  readonly pluggedMib?: number;

  // without it the sleep only writes the snapshot, and the caller settles the imp's row
  readonly commit?: SleepCommit;
}

// What a sleep's steps ask of the rest of impd, by imp ID, so a sleep that a restart cut finishes
// without the closures of the process that queued it.
export type SleepCalls = Pick<
  WakeDependencies,
  | 'admitImp'
  | 'commitSnapshotPool'
  | 'probeRunningVm'
  | 'readHugePages'
  | 'readKernelFault'
  | 'readOomKills'
  | 'sampleKernelFault'
  | 'stopOomKilledImp'
  | 'writeVmEnd'
>;

export interface SleepOperationDeps {
  // the sleep steps of the VM runtime, which is built after this operation
  readonly findVMs: () => VmSleeps;

  // what the steps ask of the imp service, which is built after the VM runtime
  readonly findCalls: () => SleepCalls;

  // what a stop notice commits with the sleep's row
  readonly prepareSleepRows: PrepareSleepRows | undefined;

  // the staging folder of a sleep that commits an artifact, and the artifact's commit
  readonly storage: Pick<
    StorageBackend,
    'openStage' | 'openPart' | 'removeArtifact' | 'cloneMemory'
  >;
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;

  // stamps the event that the last step's write appends
  readonly now: () => number;
}

export interface SleepOperation {
  readonly definition: OperationDefinition<SleepParams, ImpTransaction>;
  readonly forcedDefinition: OperationDefinition<ForcedSleepParams, ImpTransaction>;

  // what the sleep that ran in this process measured, by operation
  readonly readTimings: (operationId: string) => Readonly<Record<string, number>>;

  // the survivor that a failed undo found, and the error that a step threw, which only this process
  // knows: a sleep that a restart cut has neither
  readonly findSurvivor: (operationId: string) => VmSurvivedError | undefined;
  readonly findFailure: (operationId: string) => Error | undefined;

  // The imp of a live sleep holds its admission, so the undo of the pause resumes the VM without
  // asking admission again. A sleep that a restart cut doesn't, and its undo asks.
  readonly markLive: (impId: string) => void;
  readonly forgetLive: (impId: string) => void;
  readonly removeRecords: (operationId: string) => void;
}

export interface MemorySavesDeps extends Omit<SleepOperationDeps, 'findVMs'> {
  // the VM runtime, which is built after the saves
  readonly findRuntime: () => { readonly sleeps: VmSleeps };

  // the operation runner, which is built after the saves
  readonly findRunner: () => OperationRunner<ImpTransaction>;
  readonly readOperation: (id: string) => Promise<Operation | null>;
}

// Saves the memory of a running VM and stops the VM: a sleep, or a snapshot that only a person
// reads.
export interface MemorySaves {
  readonly definitions: readonly (
    | SleepOperation['definition']
    | SleepOperation['forcedDefinition']
  )[];

  // Returns how long each part took. Throws VmSurvivedError when a process of the VM is left, and
  // SleepOomKillError when the memory limit killed the VM.
  readonly sleepVM: (
    handle: VmHandle,
    plan: SleepPlan,
  ) => Promise<Readonly<Record<string, number>>>;
}
