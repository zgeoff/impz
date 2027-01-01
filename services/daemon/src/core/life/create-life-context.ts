import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { CommandRunner } from '../../platform/process/command-runner';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import type { KernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';
import type { UsageStarts } from '../../vm/host/create-usage-starts';
import type { HostResources } from '../../vm/host/host-resources';
import { createMemoryWarm } from '../../vm/runtime';
import type { CpuCgroups, JailUser, MemoryWarm } from '../../vm/runtime';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { waitForDiskWriter } from '../../vm/storage/wait-for-disk-writer';
import type { VmConfig } from '../../vm/vm-config';
import type { NewImpDeps, NewImpEgress } from '../create/types';
import type { DiskOperations } from '../drivers/disk/types';
import { deriveSlotAddress } from '../drivers/network/derive-slot-address';
import type { SlotAddress, SlotPlan } from '../drivers/network/derive-slot-address';
import type { GuestNetBytes } from '../drivers/network/types';
import type { VmDriver } from '../drivers/vm/types';
import type { VmHandle } from '../drivers/vm/vm-handle';
import type { ArtifactService } from '../files/artifacts/types';
import type { DiskBudget } from '../files/disk-budget';
import type { PluggedSizes } from '../host-memory/elastic/plugged-sizes';
import type { SwapActivity } from '../host-memory/elastic/swap-activity';
import type { MemoryAdmission } from '../host-memory/memory-admission';
import { createKernelFaultReader } from '../state/create-kernel-fault-reader';
import { createVMUsage } from '../usage/create-vm-usage';
import type { VMUsageReader } from '../usage/create-vm-usage';
import { createUseTracker } from '../uses/create-use-tracker';
import type { UseTracker } from '../uses/create-use-tracker';
import type { RequireCheck } from '../write-imp/ask';
import type { StartHookCalls } from './hooks/types';
import type { SlotLeases } from './leases/create-slot-leases';
import { createVMSightings } from './match/create-vm-sightings';
import type { VMSightings } from './match/create-vm-sightings';
import { createSleepMemory } from './saved-memory/create-sleep-memory';
import type { SleepMemory } from './saved-memory/types';
import type { SleepsDependencies } from './sleep/types';
import { createMergeFlags } from './start/check-merge-flag';
import type { MergeFlags } from './start/check-merge-flag';
import type { StartDependencies } from './start/types';

export type LifeSettings = VmConfig &
  NewImpDeps['config'] &
  StartDependencies['config'] &
  SleepsDependencies['config'] & {
    readonly wakeReserveMib: number;
  };

// The drivers of the host and the stores that an imp's life works with
export interface LifeDrivers {
  readonly vms: VmDriver;
  readonly disk: DiskOperations;
  readonly storage: StorageBackend;
  readonly guestNetwork: SlotLeases;
  readonly host: HostResources;
  readonly cgroups: CpuCgroups;
  readonly identity: HostIdentity;
  readonly kernelOops: KernelOopsWatch;
  readonly usageStarts: UsageStarts;
  readonly readVMStart: (impID: string, vmID: string) => number | undefined;
  readonly readNetBytes: (tap: string) => GuestNetBytes | null;
  readonly probeUffdDevice: () => boolean;
  readonly probeTransparentHugePages: () => boolean;
  readonly growFilesystem: (disk: string) => Promise<boolean>;

  // runs the page handler's warm of a memory file after a sleep
  readonly runCommand: CommandRunner;
}

export interface LifeContextDeps extends LifeDrivers {
  readonly config: LifeSettings;
  readonly db: ImpDatabase;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly sleep: (durationMs: number) => Promise<void>;
  readonly sleepTiming: {
    readonly now: () => number;
    readonly sleep: (durationMs: number) => Promise<void>;
  };
  readonly slotPlan: SlotPlan;
  readonly requireCheck: RequireCheck;
  readonly readLegacySessions: (vm: string | null) => readonly SeenSession[] | undefined;
  readonly inners: {
    readonly forget: (id: string) => void;
  };
  readonly startHooks: Pick<StartHookCalls, 'requireStart' | 'runAfterStart'>;

  // an imp holds the artifact it was cloned from, and drops it with its row
  readonly artifacts: Pick<
    ArtifactService,
    'holdArtifact' | 'releaseArtifact' | 'readTagged' | 'commitStaged'
  >;
  readonly admission: MemoryAdmission;
  readonly diskBudget: DiskBudget;
  readonly egress: NewImpEgress;
  readonly pluggedSizes: PluggedSizes;
  readonly swapActivity: SwapActivity;
}

export interface LifeContext extends LifeContextDeps {
  readonly now: () => number;
  readonly tracker: UseTracker;
  readonly findPaths: (impId: string) => ImpPaths;

  // the VMs that the startup adoption found, by imp ID: a row that an older impd wrote has no VM ID
  // until the adoption ends, so its liveness reads the handle here
  readonly adoptedHandles: Map<string, VmHandle & { readonly hasLiveStrays?: boolean }>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
  readonly sightings: VMSightings;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly findJailUser: (imp: Readonly<ImpRecord>) => JailUser | null;
  readonly waitForWriter: (impId: string) => Promise<void>;
  readonly mergeFlags: MergeFlags;
  readonly priorityNames: Map<string, string>;
  readonly usage: VMUsageReader;

  // reads a memory file into the page cache after a sleep on 2 MiB pages
  readonly memoryWarm: MemoryWarm | null;

  // the memory that an imp sleeps on, as artifacts keep it
  readonly sleepMemory: SleepMemory;
}

// What every part of an imp's life shares
export function createLifeContext(deps: Readonly<LifeContextDeps>): LifeContext {
  const now = deps.clock.now;
  const admission = deps.admission;
  const kernelOops = deps.kernelOops;
  const hugePages = deps.config.hugePages;

  const priorityNames = new Map<string, string>();

  const findPaths = (impId: string) => deps.storage.resolveImpPaths(impId);

  const sightings = createVMSightings({
    now,
    probeVm: deps.vms.probeVm,
    threads: deps.host.threads,
  });

  return {
    ...deps,
    now,
    tracker: createUseTracker(),
    findPaths,
    adoptedHandles: new Map(),
    faults: createKernelFaultReader({
      readOopsSeenAt: kernelOops.readOopsSeenAt,
      sampleOopsOwners: () => kernelOops.sampleOopsOwners?.(sightings.listThreadOwners),
      readCurrentBootId: kernelOops.readCurrentBootId,
      readOopsOwners: () => kernelOops.readOopsOwners(sightings.listThreadOwners),
      readVMStart: deps.readVMStart,
    }),
    sightings,
    findAddress: (slot) => deriveSlotAddress(slot, deps.slotPlan),
    findJailUser: (imp) =>
      deps.config.jailerBin === null || imp.jailUid === null
        ? null
        : { uid: imp.jailUid, gid: imp.jailUid },
    waitForWriter: (id) => waitForDiskWriter(findPaths(id).disk, deps.runCommand),
    priorityNames,
    admission: {
      ...admission,
      admit: (request) =>
        admission.admit({
          ...request,
          priorityName: request.priorityName ?? priorityNames.get(request.id),
        }),
    },
    mergeFlags: createMergeFlags(),
    usage: createVMUsage({
      host: deps.host,
      readNetBytes: deps.readNetBytes,
      findInterface: (imp) => findUsageInterface(deps.guestNetwork, imp),
      readImp: async (vmID) => {
        const imp = await deps.db
          .selectFrom('imps')
          .select(['id', 'slot'])
          .where('vm_id', '=', vmID)
          .executeTakeFirst();

        return imp ?? null;
      },
      starts: deps.usageStarts,
    }),
    memoryWarm:
      hugePages === null
        ? null
        : createMemoryWarm({
            handlerBin: hugePages.handlerBin,
            capMib: hugePages.warmCapMib,
            run: deps.runCommand,
          }),
    sleepMemory: createSleepMemory({
      disk: deps.disk,
      db: deps.db,
      artifacts: deps.artifacts,
      storage: deps.storage,
    }),
  };
}

function findUsageInterface(
  network: Pick<SlotLeases, 'findLease'>,
  imp: Readonly<{ id: string; slot: number }>,
): string | null {
  const lease = network.findLease({ slot: imp.slot });

  if (lease?.impId !== imp.id) {
    return null;
  }

  return match(lease.attachment)
    .with({ kind: 'netns' }, (device) => device.hostIf)
    .with({ kind: 'host-tap' }, (device) => device.tap)
    .with({ kind: 'datagram' }, () => null)
    .exhaustive();
}
