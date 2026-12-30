import { lstatSync, mkdirSync } from 'node:fs';
import type { Clock } from '@zgeoff/std';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotLease } from '../../platform/db/slot-lease';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import { readGroupRecord } from '../backends/firecracker/group-record';
import { isImpVm, isPossibleImpVm } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmBackend } from '../backends/vm-backend';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { ArtifactService } from '../storage/artifacts/types';
import type { ImpPaths } from '../storage/build-imp-paths';
import { BUILD_JAIL_ID } from '../storage/constants';
import { readImpIds } from '../storage/read-imp-ids';
import type { StorageBackend } from '../storage/storage-backend';
import { buildImpVmPaths } from '../storage/vm-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import { createForkOperation } from './create-fork-operation';
import { createGroupFinder } from './create-group-finder';
import { createLaunchSteps } from './create-launch-steps';
import { createRestoreBoot } from './create-restore-boot';
import { createSleepOperation } from './create-sleep-operation';
import { createVmCgroupSetup } from './create-vm-cgroup-setup';
import { createVmExitProbe } from './create-vm-exit-probe';
import { createWakeOperation } from './create-wake-operation';
import { makeForkVm } from './make-fork-vm';
import { makeSleepVm } from './make-sleep-vm';
import { makeWakeVm, readUnusableMemory } from './make-wake-vm';
import { pickPhase } from './pick-phase';
import { readBootOutcome } from './read-boot-outcome';
import { STATE_WAIT_MS, readStateWithin } from './read-state-within';
import type { ReadLease } from './read-step-lease';
import { removeDeadGroup } from './remove-dead-group';
import { requireLeasePlacement } from './require-lease-placement';
import { resumeAdoptedVm } from './resume-adopted-vm';
import { stopStrays } from './stop-strays';
import { trackAgentStreams } from './track-agent-streams';
import type { PrepareSleepRows, WakeDependencies } from './types';
import type { VmOperations } from './vm-operations';
import type { AdoptedVm, VmPlacement, VmRuntime } from './vm-runtime';
import type { RuntimeDriver, VmStepsDeps } from './vm-steps';

interface ImpRow {
  readonly name: string;
  readonly jailUid: number | null;
}

export interface VmRuntimeDeps {
  readonly prepareSleepRows?: PrepareSleepRows;
  readonly createDriver: (deps: VmStepsDeps) => RuntimeDriver;
  readonly runner: VmRunner;
  readonly backend: VmBackend;
  readonly groups: GroupIndex;
  readonly cgroups: CpuCgroups;
  readonly firecrackerBin: string;
  readonly isJailed: boolean;
  readonly dataDir: string;
  readonly findPaths: (impId: string) => ImpPaths;

  // the sleep's staging folder and its commit as an artifact
  readonly storage: Pick<
    StorageBackend,
    'openStage' | 'openPart' | 'removeArtifact' | 'cloneMemory' | 'createImpDisk' | 'removeImpDisk'
  >;
  readonly artifacts: Pick<ArtifactService, 'commitStaged'>;
  readonly findAddress: (slot: number) => SlotAddress;

  // the lease that a boot's or a wake's step attaches its VM to, by its ID, or by slot for an
  // operation that an older impd stored
  readonly readLease: ReadLease;

  // opens the `claiming` lease of a claim wake, once its guest has the new identity
  readonly openLease: (lease: SlotLease) => Promise<void>;

  // shuts the lease again when a claim wake that opened it fails
  readonly closeLease: (lease: SlotLease) => Promise<void>;

  // what the rows of the imps table add to a group record: the name that logs show in place of the
  // ID, and the jail uid of a VM that an older impd started, whose record names neither
  readonly readImpRows: () => Promise<ReadonlyMap<string, ImpRow>>;

  // the pid that an older impd kept in the row of each running imp, by imp ID, for the adoption to
  // match against the VM it finds: only this runtime reads it
  readonly readLegacyPids: () => Promise<ReadonlyMap<string, number>>;

  // gives a memory fork the `vm.json` of its source
  readonly copyIdentity: (sourceId: string, forkId: string) => void;

  // whether the host forks memory: the setting is on, and guests run in a jail and a namespace
  readonly hasForks: boolean;

  // how long a VM that does not answer counts as loading, before its phase is unresponsive
  readonly stateWaitMs?: number;

  // the time that the VM runtime reads, and the sleep that its waits take
  readonly clock: Pick<Clock, 'now' | 'sleep'>;

  // the durable work that a boot and a wake run as
  readonly operations: VmOperations;

  // what a wake's steps ask of impd
  readonly wake: WakeDependencies;
}

export function createVmRuntime(deps: Readonly<VmRuntimeDeps>): VmRuntime {
  const runner = deps.runner;
  const findVmPaths = (impId: string): ImpVmPaths => buildImpVmPaths(deps.findPaths(impId));

  // a VM's run directory exists before its first launch
  const prepareLaunchPaths = (impId: string): ImpVmPaths => {
    const paths = findVmPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });

    return paths;
  };

  const finder = createGroupFinder({ runner, groups: deps.groups, findVmPaths });
  const findGroup = finder.findGroup;
  const requireGroup = finder.requireGroup;
  const stateWaitMs = deps.stateWaitMs ?? STATE_WAIT_MS;
  const agentStreams = trackAgentStreams();

  const driver = deps.createDriver({
    dataDir: deps.dataDir,
    runner,
    groups: deps.groups,
    findVmPaths,
    prepareLaunchPaths,
    stateWaitMs,
    clock: deps.clock,
  });

  const steps = driver.steps;

  const probeGone = createVmExitProbe({
    scan: driver.scan,
    groups: deps.groups,
    readStartTicks: runner.readVmStartTicks,
    cgroups: deps.cgroups,
  });

  const probeVmGone = (impID: string, vmID: string) =>
    probeGone(vmID, impID, findVmPaths(impID).apiSocket);

  const findJail = (placement: VmPlacement): JailUser | null =>
    deps.isJailed && placement.jailUid !== null
      ? { uid: placement.jailUid, gid: placement.jailUid }
      : null;

  const cgroupSetup = createVmCgroupSetup({
    ...finder,
    cgroups: deps.cgroups,
    findJail,
  });

  // the cgroups that setupCgroup made ahead of a wake, which that wake takes
  const preparedCgroups = new Map<string, ImpCgroup | null>();

  const takeCgroup = (placement: VmPlacement): ImpCgroup | null => {
    const prepared = preparedCgroups.get(placement.impId);

    if (prepared === undefined) {
      return cgroupSetup.setupCgroup(placement);
    }

    preparedCgroups.delete(placement.impId);

    return prepared;
  };

  // the disks that a live boot's caller is still creating, by imp ID. Nothing is pending after a
  // restart, which a boot cut by one fails anyway.
  const pendingDisks = new Map<string, Promise<unknown>>();

  // the sizes of the disks that a template restore's caller is still creating, by imp ID
  const templateDisks = new Map<string, Promise<number>>();

  const probeStopped = (vmID: string): boolean => deps.groups.readCurrent(vmID)?.stopped === true;

  const launch = {
    clock: deps.clock,
    steps,
    findGroup,
    groups: deps.groups,
    wake: deps.wake,
    probeVmGone,
  };

  const boots = createLaunchSteps({ ...launch, kind: 'boot' });
  const wakes = createLaunchSteps({ ...launch, kind: 'wake' });

  const launchDeps = {
    groups: deps.groups,
    firecrackerBin: deps.firecrackerBin,
    findVmPaths,
    findGroup,
    readLease: deps.readLease,
    describeFailure: runner.describeFailure,
    setupCgroup: takeCgroup,
    findJail,
  };

  const boot = createBootOperation({
    ...launchDeps,
    steps: boots.steps,
    admitRecovered: deps.wake.admitRecoveredBoot,
    findAddress: deps.findAddress,
    awaitDisk: (impId) => pendingDisks.get(impId) ?? Promise.resolve(),
  });

  const wake = createWakeOperation({
    ...launchDeps,
    steps: wakes.steps,
    wake: deps.wake,
    now: deps.operations.now,
    awaitDisk: (impId) => requirePendingDisk(templateDisks, impId),
    isDiskPending: (impId) => templateDisks.has(impId),
    openLease: deps.openLease,
    closeLease: deps.closeLease,
    readOperation: deps.operations.readOperation,
    setupLiveCgroup: cgroupSetup.setupLiveCgroup,
  });

  const snapshotDeps = {
    isStopped: probeStopped,
    steps,
    storage: deps.storage,
    artifacts: deps.artifacts,
    findVmPaths,
    now: deps.operations.now,
    wake: deps.wake,
    setupCgroup: cgroupSetup.setupLiveCgroup,
  };

  const sleep = createSleepOperation({
    ...snapshotDeps,
    prepareSleepRows: deps.prepareSleepRows,
    probeSharedSocket: (handle) => {
      const group = findGroup(handle);

      return group !== null && finder.probeSharedSocket(group.pid, group.paths);
    },
    removeGroup: async (handle) => {
      const group = findGroup(handle);

      if (group === null) {
        return;
      }

      await removeDeadGroup({ runner, groups: deps.groups }, group.record, group.paths);
    },
  });

  const fork = createForkOperation({
    ...snapshotDeps,
    removeStoppedSource: async (params) => {
      const group = findGroup(buildFirecrackerHandle(params.vmId));

      if (group !== null) {
        await runner.removeJail(group.paths);

        deps.groups.remove(group.paths, group.record);
      }

      await deps.cgroups.remove(params.impId);
    },
    copyIdentity: deps.copyIdentity,
  });

  const admitted = new Set<string>();

  const restoreBoot = createRestoreBoot(boot.definition, admitted);

  const definitions = [
    boot.definition,
    restoreBoot.definition,
    wake.definition,
    wake.claimDefinition,
    wake.templateDefinition,
    sleep.definition,
    sleep.forcedDefinition,
    fork.definition,
  ];

  const operations = deps.operations.createRunner(definitions);

  const adoptImp = async (
    impId: string,
    row: ImpRow | undefined,
    legacyPid: number | undefined,
    found: ReturnType<VmRunner['listVms']>,
  ) => {
    const label = row?.name ?? impId;
    const paths = findVmPaths(impId);
    const record = readGroupRecord(paths);
    const jailUid = record?.jailUid ?? row?.jailUid ?? null;

    // impd can die before a start writes its pid file, and a retried start leaves two VMs, so the
    // socket's processes count as well.
    const pids = new Set(
      found
        .filter((vm) => vm.apiSocket === paths.apiSocket && isImpVm(vm.owner, impId, jailUid))
        .map((vm) => vm.pid),
    );

    const filed = runner.readPid(paths);

    if (
      filed !== null &&
      runner.probeVmAlive(filed, paths) &&
      isImpVm(runner.readVmOwner(filed), impId, jailUid)
    ) {
      pids.add(filed);
    }

    const recorded = record?.vmm?.pid;
    const sorted = [...pids].toSorted((left, right) => left - right);
    const primary = pickPrimary(sorted, [recorded, filed]);

    if (primary === undefined) {
      // no process serves the group, and no operation remains to clean it up
      if (record !== null) {
        if (
          record.pageHandler !== null ||
          (record.stage === undefined && record.launchedAtMs !== undefined)
        ) {
          await runner.releaseVm(paths);
        }

        await removeDeadGroup({ runner, groups: deps.groups }, record, paths);
      }

      return null;
    }

    const handle = runner.adoptVm(paths, primary, jailUid);

    // the VM exited since it was listed
    if (handle === null) {
      return null;
    }

    const current = deps.groups.readCurrent(handle.vmId);

    const previousVMID =
      current?.vmm?.pid === primary ? deps.groups.findTemporaryID(current) : null;

    const strays = sorted.filter((pid) => pid !== primary);

    const hasLiveStrays = await stopStrays(runner, label, strays, paths);

    runner.watchUffdHandler(primary, paths);

    const shared = () => finder.probeSharedSocket(primary, paths);

    const guest = {
      resumeVm: runner.resumeVm,
      readVmState: runner.readVmState,
      probeSharedSocket: shared,
    };

    const resume = () => resumeAdoptedVm(guest, label, primary, paths);

    const state = await readStateWithin(guest, paths, stateWaitMs, deps.clock);

    const pausedOnSharedSocket = record?.stage === 'paused' && shared();

    const adopted: AdoptedVm = {
      ...(previousVMID !== null && { previousVMID }),
      handle,
      impId,
      phase: pausedOnSharedSocket ? 'paused' : pickPhase(state),
      resume,
      hasStrays: strays.length > 0,
      hasLiveStrays: hasLiveStrays || pausedOnSharedSocket,
      isNamedByLegacyRow: legacyPid === primary,
      adoptCgroup: (placement) => {
        deps.cgroups.adopt(
          impId,
          primary,
          { ...placement.cpu, pageHandler: findGroup(handle)?.record.pageHandler ?? null },
          placement.memoryMib,
        );
      },
      wake: async (admit) => {
        await admit();

        // the guest runs only after admission has its RAM
        if (adopted.phase === 'paused' && (await resume()) !== 'running') {
          throw new Error('it stays paused');
        }

        if (shared()) {
          throw new Error('another VM shares the guest socket');
        }

        return runner.finishWake(paths);
      },
    };

    return adopted;
  };

  const wakeVm = makeWakeVm({
    backend: deps.backend,
    findGroup,
    wake: deps.wake,
    clock: deps.clock,
    operation: wake,
    operations,
    readOperation: deps.operations.readOperation,
    pendingDisks: templateDisks,
    launches: wakes,
  });

  return {
    traits: {
      vmm: 'firecracker',
      hasDiffMemory: true,
      hasHugePages: true,
      hasJail: true,
      isRestoreStrict: false,
    },
    bootVm: async (plan, lease) => {
      requireLeasePlacement(plan, lease);

      // a jailed VM that can have no cgroup is refused before an operation is queued, and the
      // launch step takes the cgroup that this made
      preparedCgroups.set(plan.impId, cgroupSetup.setupCgroup(plan));

      const params = buildBootParams(plan, lease);

      if (plan.diskReady !== undefined) {
        pendingDisks.set(plan.impId, plan.diskReady);
      }

      boots.markLive(params.vmId, plan.replacedVM);

      try {
        const queued = await restoreBoot.start(operations, params, plan.parent);

        try {
          await operations.run(queued.operationId);

          return await readBootOutcome(
            { operations: deps.operations, boot, findGroup },
            queued.operationId,
            params,
          );
        } finally {
          boot.removeRecords(queued.operationId);
        }
      } finally {
        admitted.delete(params.vmId);
        boots.forgetLive(params.vmId);
        pendingDisks.delete(plan.impId);
        preparedCgroups.delete(plan.impId);
      }
    },
    setupCgroup: (placement) => {
      preparedCgroups.set(placement.impId, cgroupSetup.setupCgroup(placement));
    },
    wakeVm,
    readWakeRefusal: (request) => readUnusableMemory(deps.backend, request),
    readHostIdentity: deps.backend.readHostIdentity,
    findIncompatibility: deps.backend.findIncompatibility,
    sleepVm: makeSleepVm({
      sleep,
      runner: operations,
      operations: deps.operations,
      setupCgroup: cgroupSetup.setupLiveCgroup,
      groups: deps.groups,
      wake: deps.wake,
      requireGroup,
    }),
    removeJail: (impId) => runner.removeJail(findVmPaths(impId)),
    stopVm: driver.stopVm,
    listMemoryVMs: driver.listMemoryVMs,
    adoptVms: async () => {
      const scan = driver.scan();
      const found = scan.processes;

      // a VM whose imp has no row and no directory still shows in the process scan
      const impIds = new Set(readImpIds(deps.dataDir));

      for (const vm of scan.vms) {
        if (vm.impID !== null) {
          impIds.add(vm.impID);
        }
      }

      const rows = await deps.readImpRows();
      const legacyPids = await deps.readLegacyPids();

      // a jail whose imp has no row is an orphan, whether or not the imp's directory remains
      for (const impId of await runner.removeOrphanJails(new Set(rows.keys()))) {
        getImpdLogger('jail').info('removed the jail of imp {impId}: no imp has that id', {
          impId,
        });
      }

      const adopted = await Promise.all(
        [...impIds].map((impId) => adoptImp(impId, rows.get(impId), legacyPids.get(impId), found)),
      );

      return adopted.filter((vm) => vm !== null);
    },
    dialAgent: (handle) => ({
      connect: async (port, signal) => {
        const stream = await driver.dialAgent(handle).connect(port, signal);

        agentStreams.add(handle.vmId, stream);

        return stream;
      },
    }),
    readVmPhase: (handle) => driver.inspect(handle.vmId),
    probeVm: (handle) => {
      const group = findGroup(handle);

      return Promise.resolve(group !== null && finder.readProcessIdentity(group) === 'owned');
    },
    probeVmGone,
    probeAgent: (handle, deadlineMs) => {
      const group = findGroup(handle);

      return group === null || !finder.probeGroupVm(group)
        ? Promise.resolve(false)
        : runner.probeAgentReady(group.paths, deadlineMs);
    },
    readGuestUptimeMs: (handle) => {
      const group = findGroup(handle);

      return group === null || !finder.probeGroupVm(group)
        ? Promise.resolve(null)
        : runner.readGuestUptimeMs(group.paths);
    },
    probeDiskFree: (impId) => {
      const scan = driver.scan(true);
      const paths = findVmPaths(impId);

      return (
        lstatSync(paths.groupFile, { throwIfNoEntry: false }) === undefined &&
        !scan.strays.some((stray) => isPossibleImpVm(stray, impId, paths.apiSocket)) &&
        !scan.vms.some((vm) => vm.impID === impId) &&
        !scan.processes.some((vm) => vm.apiSocket === paths.apiSocket)
      );
    },
    growDisk: driver.growDisk,
    hotplug: driver.hotplug,
    forks: deps.hasForks
      ? {
          forkVm: makeForkVm({
            fork,
            operations,
            readOperation: deps.operations,
            setupCgroup: cgroupSetup.setupLiveCgroup,
            requireGroup,
            findVmPaths,
            closeAgentStreams: agentStreams.close,
          }),
        }
      : null,
    templates: {
      create: (plan) => runner.createTemplateVm(plan),
      probeBuildGone: (vmID, apiSocket, processes) =>
        probeGone(vmID, BUILD_JAIL_ID, apiSocket, processes),
    },
  };
}

// the disk that the caller of a template restore makes; none is pending after a restart
function requirePendingDisk(
  disks: ReadonlyMap<string, Promise<number>>,
  impId: string,
): Promise<number> {
  const pending = disks.get(impId);

  if (pending === undefined) {
    return Promise.reject(new Error(`no disk of imp ${impId} is pending for its restore`));
  }

  return pending;
}

// the process that the record names, then the one the pid file names, then the oldest
function pickPrimary(pids: readonly number[], named: readonly (number | null | undefined)[]) {
  return named.find((pid) => pid !== null && pid !== undefined && pids.includes(pid)) ?? pids[0];
}
