import type { EgressPolicy } from '@impz/api';
import type { OperationRunner } from '@impz/durable';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { match } from 'ts-pattern';
import type { DiskOperations } from '../../core/drivers/disk/types';
import { GROW_KIND, GROW_RECOVERY } from '../../core/life/grow/create-grow-operation';
import type { StartHookCalls } from '../../core/life/hooks/types';
import type { SlotLeases } from '../../core/life/leases/create-slot-leases';
import type { MemoryLoads } from '../../core/life/load/types';
import { RESTART_KIND, RESTART_RECOVERY } from '../../core/life/restart/create-restart-operation';
import { RESTORE_KIND } from '../../core/life/restore/create-restore-operation';
import { pickRestoreReason } from '../../core/life/restore/pick-restore-reason';
import type { MemorySaves } from '../../core/life/sleep/types';
import { TEMPLATES_OFF_REASON } from '../../core/life/start/templates-off-reason';
import type { Boots } from '../../core/life/start/types';
import { createKernelFaultReader } from '../../core/state/create-kernel-fault-reader';
import type { RequireCheck } from '../../core/write-imp/ask';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { Ipv6Plan } from '../../host-net/net/ipv6-plan';
import type { NetnsDevices } from '../../host-net/net/netns-devices';
import type { GuestNetBytes } from '../../host-net/net/read-guest-net-bytes';
import type { TapDevices } from '../../host-net/net/tap-devices';
import { TEMPLATE_BUILD_UID } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { isBackupCapture } from '../../platform/db/read-open-captures';
import { REMOVE_KIND, REMOVE_RECOVERY } from '../../platform/db/read-open-removals';
import type { ClaimToken, RequireLiveCredential } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import type { CommandRunner } from '../../platform/process/command-runner';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import type { StartTimer } from '../../platform/process/start-timer';
import type { SeenSession } from '../../vm/agent-client/seen-session';
import type { KernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';
import type { UsageStarts } from '../../vm/host/create-usage-starts';
import type { HostResources } from '../../vm/host/host-resources';
import type { MemoryAdmission } from '../../vm/imps-contract/memory-admission';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { createPluggedSizes } from '../../vm/memory/plugged-sizes';
import type { PluggedSizes } from '../../vm/memory/plugged-sizes';
import { createSwapActivity } from '../../vm/memory/swap-activity';
import type { SwapActivity } from '../../vm/memory/swap-activity';
import { createMemoryWarm } from '../../vm/runtime';
import type { CpuCgroups, JailUser, MemoryWarm } from '../../vm/runtime';
import { RESTORE_BOOT_KIND } from '../../vm/runtime/boot-params';
import type { VmRuntime } from '../../vm/runtime/vm-runtime';
import { TEMPLATE_RESTORE_KIND } from '../../vm/runtime/wake-params';
import { createSleepMemory } from '../../vm/sleep/create-sleep-memory';
import type { SleepMemory } from '../../vm/sleep/types';
import type { HostIdentity } from '../../vm/sleep/vm-identity';
import type { ArtifactService } from '../../vm/storage/artifacts/types';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../../vm/storage/constants';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import type { DiskBudget } from '../../vm/storage/disk-budget';
import type { CachedDiskUsage } from '../../vm/storage/disk-usage-cache';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { waitForDiskWriter } from '../../vm/storage/wait-for-disk-writer';
import { createBootTemplates } from '../../vm/templates/boot-templates';
import type { BootTemplates } from '../../vm/templates/boot-templates';
import { createMemoryLock } from '../../vm/templates/create-memory-lock';
import type { ImpsConfig } from '../imps-config';
import { buildActivityTracker } from './activity-tracker';
import type { ActivityTracker } from './activity-tracker';
import { createMergeFlags } from './check-merge-flag';
import type { MergeFlags } from './check-merge-flag';
import { createResourceSampler } from './resource-sampler';
import type { ResourceSampler } from './resource-sampler';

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
  readonly operations: Pick<OperationRunner<ImpTransaction>, 'listParked' | 'failParked'>;
  readonly taps: TapDevices;

  // the devices of a guest's namespace, when namespaces are on
  readonly netns?: NetnsDevices;

  readonly guestNetwork: SlotLeases;
  readonly startHooks: Pick<StartHookCalls, 'requireStart' | 'runAfterStart'>;
  readonly boots: Boots;
  readonly loads: MemoryLoads;
  readonly saves: MemorySaves;
  readonly vms: VmRuntime;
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

  readonly templates?: BootTemplates | null;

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
  readonly vms: VmRuntime;
  readonly disk: DiskOperations;
  readonly storage: StorageBackend;
  readonly cgroups: CpuCgroups;

  readonly templates: BootTemplates | null;
  readonly findPaths: (impId: string) => ImpPaths;

  // the VMs that the startup adoption found, by imp ID: a row that an older impd wrote has no VM ID
  // until the adoption ends, so its liveness reads the handle here
  readonly adoptedHandles: Map<string, VmHandle & { readonly hasLiveStrays?: boolean }>;
  readonly faults: ReturnType<typeof createKernelFaultReader>;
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

  readonly resources: ResourceSampler;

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

  const resources = createResourceSampler({
    now,
    host: deps.host,
    readNetBytes: deps.readNetBytes,
    starts: deps.usageStarts,
  });

  const vms: ImpVms = {
    disk: deps.disk,
    tracker: buildActivityTracker(),
    guestNetwork: deps.guestNetwork,
    startHooks: deps.startHooks,
    boots: deps.boots,
    loads: deps.loads,
    saves: deps.saves,
    vms: deps.vms,
    storage: deps.storage,
    cgroups,
    templates:
      deps.templates === undefined ? createDefaultTemplates(deps, cgroups) : deps.templates,
    adoptedHandles: new Map(),
    faults: createKernelFaultReader({
      readOopsSeenAt: deps.kernelOops.readOopsSeenAt,
      sampleOopsOwners: () => deps.kernelOops.sampleOopsOwners?.(resources.listThreadOwners),
      readCurrentBootId: deps.kernelOops.readCurrentBootId,
      readOopsOwners: () => deps.kernelOops.readOopsOwners(resources.listThreadOwners),
      readVMStart: deps.readVMStart,
    }),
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
    resources,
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
    formatHttpsUrl: deps.formatHttpsUrl ?? (() => null),
  };

  return { ...records, ...clock, ...vms, ...memory, ...guest, ...disk, ...network };
}

function isParent(kind: string) {
  return kind === RESTART_KIND || kind === RESTORE_KIND;
}

function createDefaultTemplates(
  deps: Readonly<ImpServiceDeps>,
  cgroups: CpuCgroups,
): BootTemplates | null {
  if (!deps.config.bootTemplates || deps.vms.templates === null) {
    return null;
  }

  // a restore takes a `claiming` lease, which only the namespace driver can close
  if (deps.config.guestNetns === null) {
    getImpdLogger('imps').info(TEMPLATES_OFF_REASON);

    return null;
  }

  invariant(deps.netns, 'boot templates need namespace devices');

  return createBootTemplates({
    run: deps.runCommand,
    dataDir: deps.config.dataDir,
    db: deps.db,
    artifacts: deps.artifacts,
    storage: deps.storage,
    identity: deps.identity,
    firecrackerBin: deps.config.firecrackerBin,
    kernelPath: deps.config.kernelPath,
    minGuestUptimeMs: deps.config.sleepMinGuestUptimeMs,
    bootReservePercent: deps.config.bootReservePercent,
    ramBudgetMib: deps.config.ramBudgetMib,
    buildVm: deps.vms.templates.create,
    probeBuildGone: deps.vms.templates.probeBuildGone,
    removeBuildJail: () => deps.vms.removeJail(BUILD_JAIL_ID),
    lockMemory: createMemoryLock,
    taps: deps.taps,
    netns: { devices: deps.netns, instance: deps.config.guestNetns.instance },
    jail:
      deps.config.jailerBin === null ? null : { uid: TEMPLATE_BUILD_UID, gid: TEMPLATE_BUILD_UID },
    cgroups,
    admission: deps.admission,
    diskBudget: deps.diskBudget,
    now: deps.clock.now,
  });
}
