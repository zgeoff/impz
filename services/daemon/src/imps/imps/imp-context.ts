import type { EgressPolicy } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { isBackupCapture } from '../../core/capture/read-open-captures';
import type { DiskOperations } from '../../core/drivers/disk/types';
import type { VmDriver } from '../../core/drivers/vm/types';
import type { VmHandle } from '../../core/drivers/vm/vm-handle';
import type { ArtifactService } from '../../core/files/artifacts/types';
import { createDiskBudget } from '../../core/files/disk-budget';
import type { DiskBudget } from '../../core/files/disk-budget';
import type { CachedDiskUsage } from '../../core/files/disk-usage-cache';
import { createPluggedSizes } from '../../core/host-memory/elastic/plugged-sizes';
import type { PluggedSizes } from '../../core/host-memory/elastic/plugged-sizes';
import { createSwapActivity } from '../../core/host-memory/elastic/swap-activity';
import type { SwapActivity } from '../../core/host-memory/elastic/swap-activity';
import type { MemoryAdmission } from '../../core/host-memory/memory-admission';
import { GROW_KIND, GROW_RECOVERY } from '../../core/life/grow/create-grow-operation';
import type { StartHookCalls } from '../../core/life/hooks/types';
import type { SlotLeases } from '../../core/life/leases/create-slot-leases';
import type { MemoryLoads } from '../../core/life/load/types';
import { TEMPLATE_RESTORE_KIND } from '../../core/life/load/wake-params';
import { createVMSightings } from '../../core/life/match/create-vm-sightings';
import type { VMSightings } from '../../core/life/match/create-vm-sightings';
import { REMOVE_KIND, REMOVE_RECOVERY } from '../../core/life/remove/read-open-removals';
import { RESTART_KIND, RESTART_RECOVERY } from '../../core/life/restart/create-restart-operation';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import { pickRestoreReason } from '../../core/life/restore/pick-restore-reason';
import { createSleepMemory } from '../../core/life/saved-memory/create-sleep-memory';
import type { SleepMemory } from '../../core/life/saved-memory/types';
import type { MemorySaves, SleepsDependencies } from '../../core/life/sleep/types';
import { RESTORE_BOOT_KIND } from '../../core/life/start/boot-params';
import type { Boots } from '../../core/life/start/types';
import type { BootTemplates } from '../../core/life/templates/boot-templates';
import { createKernelFaultReader } from '../../core/state/create-kernel-fault-reader';
import { createVMUsage } from '../../core/usage/create-vm-usage';
import type { VMUsageReader } from '../../core/usage/create-vm-usage';
import type { RequireCheck } from '../../core/write-imp/ask';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { Ipv6Plan } from '../../host-net/net/ipv6-plan';
import type { NetnsDevices } from '../../host-net/net/netns-devices';
import type { GuestNetBytes } from '../../host-net/net/read-guest-net-bytes';
import type { TapDevices } from '../../host-net/net/tap-devices';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ClaimToken, RequireLiveCredential } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { CommandRunner } from '../../platform/process/command-runner';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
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
import type { ImpsConfig } from '../imps-config';
import { buildActivityTracker } from './activity-tracker';
import type { ActivityTracker } from './activity-tracker';
import { createMergeFlags } from './check-merge-flag';
import type { MergeFlags } from './check-merge-flag';

interface NewPolicy {
  readonly policy: EgressPolicy;

  // by name; a missing one is made, or refuses the create
  readonly networks: readonly string[];
  readonly makesNetworks: boolean;
}

interface ImpEgress {
  readonly requirePolicy: (policy: EgressPolicy) => void;

  // writes what a new imp may reach, in the transaction that makes the imp
  readonly writeNewPolicy: (
    trx: ImpTransaction,
    impID: string,
    chosen: NewPolicy,
    token?: ClaimToken,
  ) => Promise<void>;
}

const NO_EGRESS: ImpEgress = {
  requirePolicy: () => {},
  writeNewPolicy: () => Promise.resolve(),
};

interface SleepTiming {
  readonly now: () => number;
  readonly sleep: (durationMs: number) => Promise<void>;
}

export interface ImpServiceDeps {
  readonly countSessions?: ((imp: ImpRecord) => Promise<number | undefined>) | undefined;
  readonly readLegacySessions?:
    | ((vm: string | null) => readonly SeenSession[] | undefined)
    | undefined;
  readonly inners: {
    readonly forget: (id: string) => void;
  };
  readonly requireCheck: RequireCheck;
  readonly requireLiveCredential: RequireLiveCredential;
  readonly readVMStart?: (impID: string, vmID: string) => number | undefined;
  readonly usageStarts: UsageStarts;
  readonly featureKinds?: readonly string[];
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly operations: Pick<
    OperationRunner<ImpTransaction>,
    'listParked' | 'failParked' | 'isTargetCut'
  >;
  readonly taps: TapDevices;

  // the devices of a guest's namespace, when namespaces are on
  readonly netns?: NetnsDevices;

  readonly guestNetwork: SlotLeases;
  readonly startHooks: Pick<StartHookCalls, 'requireStart' | 'runAfterStart'>;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly saves: MemorySaves;
  readonly memoryCapture: SleepsDependencies['memoryCapture'];
  readonly vms: VmDriver;
  readonly disk: DiskOperations;
  readonly storage: StorageBackend;
  readonly artifacts: Pick<
    ArtifactService,
    'holdArtifact' | 'releaseArtifact' | 'readTagged' | 'commitStaged'
  >;

  readonly admission: MemoryAdmission;

  readonly identity: HostIdentity;

  readonly ipv6?: Ipv6Plan | null;

  readonly host: HostResources;

  readonly probeUffdDevice: () => boolean;
  readonly probeTransparentHugePages: () => boolean;

  // An older tailnet node can hold the configured name, so the live name can
  // differ from it.
  readonly readTailnetHostname?: () => Promise<string | null>;

  readonly readServiceUrl?: (
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
  ) => string | null;
  readonly readPublicUrl?: (
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
  ) => Promise<string | null>;
  readonly formatHttpsUrl?: (label: string) => string | null;

  readonly clock: Pick<Clock, 'now' | 'schedule'>;

  readonly sleep: (durationMs: number) => Promise<void>;

  readonly sleepTiming: SleepTiming;

  readonly execStartTimer?: StartTimer;

  readonly diskBudget?: DiskBudget;

  readonly readDiskUsage?: (impId: string) => CachedDiskUsage | undefined;

  readonly growFilesystem: (disk: string) => Promise<boolean>;
  readonly egress?: ImpEgress;

  readonly cgroups: CpuCgroups;

  readonly templates: BootTemplates | null;

  readonly pluggedSizes?: PluggedSizes;

  readonly swapActivity?: SwapActivity;

  readonly kernelOops: KernelOopsWatch;

  readonly readNetBytes: (tap: string) => GuestNetBytes | null;

  // runs the page handler's warm of a memory file after a sleep
  readonly runCommand: CommandRunner;
}

export interface ImpHost {
  readonly listParked: () => readonly (ReturnType<
    ImpServiceDeps['operations']['listParked']
  >[number] & { readonly impIds: readonly string[] })[];

  // whether a stop of impd left work on this imp open
  readonly isCut: (id: string) => boolean;
  readonly config: ImpsConfig;
  readonly db: ImpDatabase;
  readonly requireCheck: RequireCheck;
  readonly requireLiveCredential: RequireLiveCredential;
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'listParked' | 'failParked'>;
  readonly identity: HostIdentity;
  readonly host: HostResources;
}

export interface ImpClock {
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
  readonly now: () => number;
  readonly sleep: (durationMs: number) => Promise<void>;
  readonly sleepTiming: SleepTiming;
  readonly execStartTimer: StartTimer;
}

export interface ImpVms {
  readonly tracker: ActivityTracker;
  readonly guestNetwork: SlotLeases;
  readonly startHooks: Pick<StartHookCalls, 'requireStart' | 'runAfterStart'>;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly saves: MemorySaves;
  readonly memoryCapture: SleepsDependencies['memoryCapture'];
  readonly vms: VmDriver;
  readonly disk: DiskOperations;
  readonly storage: StorageBackend;
  readonly cgroups: CpuCgroups;

  readonly templates: BootTemplates | null;
  readonly findPaths: (impId: string) => ImpPaths;

  // the VMs that the startup adoption found, by imp ID: a row that an older impd wrote has no VM ID
  // until the adoption ends, so its liveness reads the handle here
  readonly adoptedHandles: Map<string, VmHandle & { readonly hasLiveStrays?: boolean }>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
  readonly sightings: VMSightings;
  readonly findAddress: (slot: number) => SlotAddress;
  readonly findUsageInterface: (imp: Readonly<{ id: string; slot: number }>) => string | null;

  readonly findJailUser: (imp: Readonly<ImpRecord>) => JailUser | null;
  readonly growFilesystem: (disk: string) => Promise<boolean>;
  readonly waitForWriter: (impId: string) => Promise<void>;
  readonly kernelOops: KernelOopsWatch;
}

export interface ImpMemory {
  readonly admission: MemoryAdmission;
  readonly probeUffdDevice: () => boolean;
  readonly probeTransparentHugePages: () => boolean;
  readonly mergeFlags: MergeFlags;
  readonly priorityNames: Map<string, string>;

  readonly pluggedSizes: PluggedSizes;

  readonly swapActivity: SwapActivity;

  readonly usage: VMUsageReader;

  // reads a memory file into the page cache after a sleep on 2 MiB pages
  readonly memoryWarm: MemoryWarm | null;
}

export interface ImpGuest {
  readonly readLegacySessions: ImpServiceDeps['readLegacySessions'];
  readonly inners: ImpServiceDeps['inners'];
}

export interface ImpDisk {
  // an imp holds the artifact it was cloned from, and drops it with its row
  readonly artifacts: Pick<ArtifactService, 'holdArtifact' | 'releaseArtifact' | 'readTagged'>;

  // the memory that an imp sleeps on, as artifacts keep it
  readonly sleepMemory: SleepMemory;
  readonly diskBudget: DiskBudget;
  readonly readDiskUsage: (impId: string) => CachedDiskUsage | undefined;
}

export interface ImpNetwork {
  readonly egress: ImpEgress;
  readonly readTailnetHostname: (() => Promise<string | null>) | undefined;
  readonly readServiceUrl: (
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
  ) => string | null;

  // null for an imp that is not on the internet
  readonly readPublicUrl: (
    imp: Readonly<Pick<ImpRecord, 'id' | 'project' | 'name'>>,
  ) => Promise<string | null>;
  readonly formatHttpsUrl: (label: string) => string | null;
}

export type ImpContext = ImpHost & ImpClock & ImpVms & ImpMemory & ImpGuest & ImpDisk & ImpNetwork;

export function createImpContext(deps: ImpServiceDeps): ImpContext {
  const slotPlan = {
    subnet: deps.config.subnet,
    portBase: deps.config.portBase,
    prefix6: deps.ipv6?.prefix ?? null,
  };

  const now = deps.clock.now;
  const cgroups = deps.cgroups;

  const diskBudget =
    deps.diskBudget ??
    createDiskBudget({
      storage: deps.storage,
      reserveBytes: deps.config.diskReserveBytes,
    });

  const records: ImpHost = {
    operations: deps.operations,
    listParked: () => {
      const parked = deps.operations.listParked();

      const ordered = parked.toSorted(
        (left, right) => Number(isParent(right.kind)) - Number(isParent(left.kind)),
      );

      return ordered.map((entry) => {
        const impIds: string[] = [];

        if (
          entry.targetId !== null &&
          !isBackupCapture(entry) &&
          deps.featureKinds?.includes(entry.kind) !== true
        ) {
          impIds.push(entry.targetId);
        }

        if (entry.kind === REMOVE_KIND) {
          return Object.assign(entry, { why: REMOVE_RECOVERY, impIds });
        }

        if (entry.kind === GROW_KIND) {
          return Object.assign(entry, { why: GROW_RECOVERY, impIds });
        }

        if (entry.kind === RESTART_KIND) {
          return Object.assign(entry, { why: RESTART_RECOVERY, impIds });
        }

        const why =
          entry.kind === RESTORE_KIND ||
          entry.kind === RESTORE_BOOT_KIND ||
          entry.kind === TEMPLATE_RESTORE_KIND
            ? pickRestoreReason(entry)
            : entry.why;

        return Object.assign(entry, { why, impIds });
      });
    },
    isCut: deps.operations.isTargetCut,
    config: deps.config,
    db: deps.db,
    requireCheck: deps.requireCheck,
    requireLiveCredential: deps.requireLiveCredential,
    identity: deps.identity,
    host: deps.host,
  };

  const clock: ImpClock = {
    clock: deps.clock,
    now,
    sleep: deps.sleep,
    sleepTiming: deps.sleepTiming,
    execStartTimer: deps.execStartTimer ?? startRealTimer,
  };

  const findAddress = (slot: number) => deriveSlotAddress(slot, slotPlan);

  const sightings = createVMSightings({
    now,
    probeVm: deps.vms.probeVm,
    threads: deps.host.threads,
  });

  const vms: ImpVms = {
    disk: deps.disk,
    tracker: buildActivityTracker(),
    guestNetwork: deps.guestNetwork,
    startHooks: deps.startHooks,
    boots: deps.boots,
    loads: deps.loads,
    saves: deps.saves,
    memoryCapture: deps.memoryCapture,
    vms: deps.vms,
    storage: deps.storage,
    cgroups,
    templates: deps.templates,
    adoptedHandles: new Map(),
    faults: createKernelFaultReader({
      readOopsSeenAt: deps.kernelOops.readOopsSeenAt,
      sampleOopsOwners: () => deps.kernelOops.sampleOopsOwners?.(sightings.listThreadOwners),
      readCurrentBootId: deps.kernelOops.readCurrentBootId,
      readOopsOwners: () => deps.kernelOops.readOopsOwners(sightings.listThreadOwners),
      readVMStart: deps.readVMStart,
    }),
    sightings,
    findPaths: (impId) => deps.storage.resolveImpPaths(impId),
    findAddress,
    findUsageInterface: (imp) => {
      const lease = deps.guestNetwork.findLease({ slot: imp.slot });

      if (lease?.impId !== imp.id) {
        return null;
      }

      return match(lease.attachment)
        .with({ kind: 'netns' }, (device) => device.hostIf)
        .with({ kind: 'host-tap' }, (device) => device.tap)
        .with({ kind: 'datagram' }, () => null)
        .exhaustive();
    },
    findJailUser: (imp) =>
      deps.config.jailerBin === null || imp.jailUid === null
        ? null
        : { uid: imp.jailUid, gid: imp.jailUid },
    growFilesystem: deps.growFilesystem,
    waitForWriter: (id) =>
      waitForDiskWriter(deps.storage.resolveImpPaths(id).disk, deps.runCommand),
    kernelOops: deps.kernelOops,
  };

  const priorityNames = new Map<string, string>();

  const memory: ImpMemory = {
    admission: {
      ...deps.admission,
      admit: (request) =>
        deps.admission.admit({
          ...request,
          priorityName: request.priorityName ?? priorityNames.get(request.id),
        }),
    },
    probeUffdDevice: deps.probeUffdDevice,
    probeTransparentHugePages: deps.probeTransparentHugePages,
    mergeFlags: createMergeFlags(),
    priorityNames,
    pluggedSizes: deps.pluggedSizes ?? createPluggedSizes(),
    swapActivity: deps.swapActivity ?? createSwapActivity(0),
    usage: createVMUsage({
      host: deps.host,
      readNetBytes: deps.readNetBytes,
      findInterface: vms.findUsageInterface,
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
      deps.config.hugePages === null
        ? null
        : createMemoryWarm({
            handlerBin: deps.config.hugePages.handlerBin,
            capMib: deps.config.hugePages.warmCapMib,
            run: deps.runCommand,
          }),
  };

  const guest: ImpGuest = {
    readLegacySessions: deps.readLegacySessions,
    inners: deps.inners,
  };

  const disk: ImpDisk = {
    artifacts: deps.artifacts,
    sleepMemory: createSleepMemory({
      disk: deps.disk,
      db: deps.db,
      artifacts: deps.artifacts,
      storage: deps.storage,
    }),
    diskBudget,
    readDiskUsage: deps.readDiskUsage ?? (() => {}),
  };

  const network: ImpNetwork = {
    egress: deps.egress ?? NO_EGRESS,
    readTailnetHostname: deps.readTailnetHostname,
    readServiceUrl: deps.readServiceUrl ?? (() => null),
    readPublicUrl: deps.readPublicUrl ?? (() => Promise.resolve(null)),
    formatHttpsUrl: deps.formatHttpsUrl ?? (() => null),
  };

  return { ...records, ...clock, ...vms, ...memory, ...guest, ...disk, ...network };
}

function isParent(kind: string) {
  return kind === RESTART_KIND || kind === RESTORE_KIND;
}
