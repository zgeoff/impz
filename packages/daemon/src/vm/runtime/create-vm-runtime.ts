import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import type { SlotAddress } from '../../host-net/net/derive-slot-address';
import type { SlotLease } from '../../platform/db/slot-lease';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import { createVsockDial } from '../backends/firecracker/create-vsock-dial';
import { readGroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type { StartedVm, VmRunner } from '../backends/firecracker/vm-runner';
import type { VmBackend } from '../backends/vm-backend';
import { buildFirecrackerHandle, buildVmId } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ArtifactService } from '../storage/artifacts/types';
import type { ImpPaths } from '../storage/build-imp-paths';
import { readImpIds, readSocketImpId } from '../storage/read-imp-ids';
import type { StorageBackend } from '../storage/storage-backend';
import { buildImpVmPaths } from '../storage/vm-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import { BootResultSchema } from './boot-params';
import type { BootParams } from './boot-params';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import { createGroupFinder } from './create-group-finder';
import { createSleepOperation } from './create-sleep-operation';
import { createWakeOperation } from './create-wake-operation';
import { makeWakeVm } from './make-wake-vm';
import { NoJailCgroupError } from './no-jail-cgroup-error';
import { pickPhase } from './pick-phase';
import { STATE_WAIT_MS, readStateWithin } from './read-state-within';
import type { ReadLease } from './read-step-lease';
import { removeDeadGroup } from './remove-dead-group';
import { requireLeasePlacement } from './require-lease-placement';
import { settleSleep } from './settle-sleep';
import { SleepParamsSchema } from './sleep-params';
import type { WakeDependencies } from './types';
import type { VmOperations } from './vm-operations';
import type { AdoptedVm, RunningVm, VmPhase, VmPlacement, VmRuntime } from './vm-runtime';
import { createVmSteps } from './vm-steps';

interface ImpRow {
  readonly name: string;
  readonly jailUid: number | null;
}

export interface VmRuntimeDeps {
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
    'openStage' | 'openPart' | 'removeArtifact' | 'cloneMemory'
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

  // how long a VM that does not answer counts as loading, before its phase is unresponsive
  readonly stateWaitMs?: number;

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

  const steps = createVmSteps({
    runner,
    groups: deps.groups,
    findVmPaths,
    prepareLaunchPaths,
    stateWaitMs,
  });

  const findJail = (placement: VmPlacement): JailUser | null =>
    deps.isJailed && placement.jailUid !== null
      ? { uid: placement.jailUid, gid: placement.jailUid }
      : null;

  const setupCgroup = (placement: VmPlacement): ImpCgroup | null => {
    const cgroup = deps.cgroups.setup(placement.impId, placement.cpu, placement.memoryMib);

    if (cgroup === null && findJail(placement) !== null) {
      throw new NoJailCgroupError();
    }

    return cgroup;
  };

  // the cgroups that setupCgroup made ahead of a wake, which that wake takes
  const preparedCgroups = new Map<string, ImpCgroup | null>();

  const takeCgroup = (placement: VmPlacement): ImpCgroup | null => {
    const prepared = preparedCgroups.get(placement.impId);

    if (prepared === undefined) {
      return setupCgroup(placement);
    }

    preparedCgroups.delete(placement.impId);

    return prepared;
  };

  // the disks that a live boot's caller is still creating, by imp ID. Nothing is pending after a
  // restart, which a boot cut by one fails anyway.
  const pendingDisks = new Map<string, Promise<unknown>>();

  const boot = createBootOperation({
    steps,
    groups: deps.groups,
    firecrackerBin: deps.firecrackerBin,
    findVmPaths,
    findGroup,
    findAddress: deps.findAddress,
    readLease: deps.readLease,
    describeFailure: runner.describeFailure,
    setupCgroup: takeCgroup,
    findJail,
    awaitDisk: (impId) => pendingDisks.get(impId) ?? Promise.resolve(),
  });

  const wake = createWakeOperation({
    steps,
    groups: deps.groups,
    firecrackerBin: deps.firecrackerBin,
    findVmPaths,
    findGroup,
    describeFailure: runner.describeFailure,
    wake: deps.wake,
    now: deps.operations.now,
    setupCgroup: takeCgroup,
    readLease: deps.readLease,
    openLease: deps.openLease,
    closeLease: deps.closeLease,
    readOperation: deps.operations.readOperation,
    applyCgroupLimit: (placement) =>
      deps.cgroups.setup(placement.impId, placement.cpu, placement.memoryMib)?.applyLimit(),
    findJail,
  });

  const sleep = createSleepOperation({
    steps,
    storage: deps.storage,
    artifacts: deps.artifacts,
    findVmPaths,
    now: deps.operations.now,
    wake: deps.wake,
    removeGroup: async (handle) => {
      const group = findGroup(handle);

      if (group === null) {
        return;
      }

      await removeDeadGroup({ runner, groups: deps.groups }, group.record.impId, group.paths);
    },
    setupCgroup: (placement) =>
      deps.cgroups.setup(placement.impId, placement.cpu, placement.memoryMib),
  });

  const definitions = [boot.definition, wake.definition, wake.claimDefinition, sleep.definition];
  const operations = deps.operations.createRunner(definitions);

  const stopStray = async (label: string, pid: number, paths: ImpVmPaths): Promise<boolean> => {
    try {
      // the handler belongs to the VM of the record, which this stop leaves
      await runner.stopVm(pid, paths, false, true);

      getImpdLogger('imps')
        .with({ imp: label })
        .info('killed a firecracker VM that no record owns');

      return true;
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: label })
        .warning('could not kill a VM that no record owns: {error}', {
          error: getErrorMessage(error),
        });

      return false;
    }
  };

  const stopStrays = async (
    label: string,
    strays: readonly number[],
    paths: ImpVmPaths,
  ): Promise<boolean> => {
    const stopped: boolean[] = [];

    for (const stray of strays) {
      const isStopped = await stopStray(label, stray, paths);

      stopped.push(isStopped);
    }

    return stopped.includes(false);
  };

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
        await removeDeadGroup({ runner, groups: deps.groups }, impId, paths);
      }

      return null;
    }

    const handle = runner.adoptVm(paths, primary, jailUid);

    // the VM exited since it was listed
    if (handle === null) {
      return null;
    }

    const strays = sorted.filter((pid) => pid !== primary);

    const hasLiveStrays = await stopStrays(label, strays, paths);

    runner.watchUffdHandler(primary, paths);

    const state = await readStateWithin(runner, paths, stateWaitMs);

    const adopted: AdoptedVm = {
      handle,
      impId,
      phase: pickPhase(state),
      resume: () => resumeVm(label, primary, paths),
      hasStrays: strays.length > 0,
      hasLiveStrays,
      isNamedByLegacyRow: legacyPid === primary,
      adoptCgroup: (placement) => {
        deps.cgroups.adopt(impId, primary, placement.cpu, placement.memoryMib);
      },
      wake: async (admit) => {
        await admit();

        // the guest runs only after admission has its RAM
        if (adopted.phase === 'paused' && (await resumeVm(label, primary, paths)) !== 'running') {
          throw new Error('it stays paused');
        }

        return runner.finishWake(paths);
      },
    };

    return adopted;
  };

  // The reconciler resumes a paused VM only once the row of its imp says a guest may run: a cut
  // sleep or a cut wake leaves its seal landing before the guest runs.
  const resumeVm = async (label: string, pid: number, paths: ImpVmPaths): Promise<VmPhase> => {
    try {
      await runner.resumeVm(pid, paths);

      getImpdLogger('imps').with({ imp: label }).info('resumed the VM a cut sleep left paused');

      return 'running';
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: label })
        .warning('could not resume its paused VM: {error}', { error: getErrorMessage(error) });

      return 'paused';
    }
  };

  // what the finished operation says: the VM, or the error of the step that ended the boot
  const readBootOutcome = async (operationId: string, params: BootParams): Promise<RunningVm> => {
    const operation = await deps.operations.readOperation(operationId);

    invariant(operation !== null, `the boot operation ${operationId} has no row`);

    if (operation.state === 'succeeded') {
      const guest = BootResultSchema.parse(operation.result);

      return {
        handle: buildFirecrackerHandle(params.vmId),
        hugePages: params.hugePages ?? 'None',
        firecrackerVersion: guest.firecrackerVersion,
        agentVersion: guest.agentVersion,
        timings: boot.readTimings(operationId),
        guestSteps: guest.guestSteps ?? undefined,
        identityReset: guest.identityReset ?? undefined,
        bootId: guest.bootId ?? undefined,
      };
    }

    const message = operation.error?.message ?? `the boot ended ${operation.state}`;

    // an undo that failed to stop the VM leaves the operation open: the group may hold the disk
    if (operation.state === 'running') {
      const survivor = boot.findSurvivor(operationId);
      const pid = findGroup(buildFirecrackerHandle(params.vmId))?.pid ?? 0;

      throw survivor ?? new VmSurvivedError(pid, message, params.vmId);
    }

    throw boot.findFailure(operationId) ?? new Error(message);
  };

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
      preparedCgroups.set(plan.impId, setupCgroup(plan));

      const params = buildBootParams(plan, lease, buildVmId());

      if (plan.diskReady !== undefined) {
        pendingDisks.set(plan.impId, plan.diskReady);
      }

      try {
        const queued = await operations.start(boot.definition, {
          params,
          principal: 'impd',
          targetId: plan.impId,
          parentId: null,
          retryKey: null,
        });

        try {
          await operations.run(queued.operationId);

          return await readBootOutcome(queued.operationId, params);
        } finally {
          boot.removeRecords(queued.operationId);
        }
      } finally {
        pendingDisks.delete(plan.impId);
        preparedCgroups.delete(plan.impId);
      }
    },
    setupCgroup: (placement) => {
      preparedCgroups.set(placement.impId, setupCgroup(placement));
    },
    wakeVm: makeWakeVm({
      backend: deps.backend,
      findGroup,
      wake: deps.wake,
      operation: wake,
      operations,
      readOperation: deps.operations.readOperation,
    }),
    readHostIdentity: deps.backend.readHostIdentity,
    findIncompatibility: deps.backend.findIncompatibility,
    sleepVm: async (handle, plan) => {
      const group = requireGroup(handle);

      if (group.pid === null) {
        throw new Error(`VM ${handle.vmId} has no firecracker process`);
      }

      const params = SleepParamsSchema.parse({
        vmId: handle.vmId,
        impId: plan.impId,
        slot: plan.slot,
        cpu: plan.cpu,
        memoryMib: plan.memoryMib,
        jailUid: plan.jailUid,
        target: plan.target ?? null,
        base: plan.base ?? null,
        pluggedMib: plan.pluggedMib ?? null,
        commit: plan.commit ?? null,
      });

      sleep.markLive(plan.impId, deps.cgroups.setup(plan.impId, plan.cpu, plan.memoryMib));

      try {
        const queued = await operations.start(sleep.definition, {
          params,
          principal: 'impd',
          targetId: plan.impId,
          parentId: null,
          retryKey: null,
        });

        try {
          await operations.run(queued.operationId);

          return await settleSleep(
            {
              operations: deps.operations,
              groups: deps.groups,
              sleep,
              wake: deps.wake,
            },
            { operationId: queued.operationId, handle, group },
          );
        } finally {
          sleep.removeRecords(queued.operationId);
        }
      } finally {
        sleep.forgetLive(plan.impId);
      }
    },
    removeJail: (impId) => runner.removeJail(findVmPaths(impId)),
    stopVm: async (handle, options) => {
      const group = findGroup(handle);

      if (group === null) {
        return;
      }

      await steps.stop(handle, options);
      await runner.removeJail(group.paths);

      // the record goes last, so a stop whose teardown failed finds its group again
      deps.groups.remove(group.paths);
    },
    adoptVms: async () => {
      const found = runner.listVms();

      // a VM whose imp has no row and no directory still shows in the process scan
      const impIds = new Set(readImpIds(deps.dataDir));

      for (const vm of found) {
        const impId = readSocketImpId(deps.dataDir, vm.apiSocket);

        if (impId !== null && isImpVm(vm.owner, impId, null)) {
          impIds.add(impId);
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
        const stream = await createVsockDial(requireGroup(handle).paths).connect(port, signal);

        return stream;
      },
    }),
    probeVm: (handle) => {
      const group = findGroup(handle);

      return Promise.resolve(group !== null && finder.probeGroupVm(group));
    },
    probeAgent: (handle, deadlineMs) => {
      const group = findGroup(handle);

      return group === null
        ? Promise.resolve(false)
        : runner.probeAgentReady(group.paths, deadlineMs);
    },
    readGuestUptimeMs: (handle) => {
      const group = findGroup(handle);

      return group === null ? Promise.resolve(null) : runner.readGuestUptimeMs(group.paths);
    },
    growDisk: (handle, bytes) => runner.growDrive(requireGroup(handle).paths, bytes),
    hotplug: {
      readGuestMemory: (handle) => runner.readGuestMemory(requireGroup(handle).paths),
      requestPluggedMib: (handle, mib) => runner.requestPluggedMib(requireGroup(handle).paths, mib),
    },
    templates: {
      create: (plan) => runner.createTemplateVm(plan),
      restore: async (plan, lease) => {
        requireLeasePlacement(plan, lease);

        const cgroup = setupCgroup(plan);
        const paths = prepareLaunchPaths(plan.impId);
        const nic = pickGuestNic(lease);

        const started = await runner.loadTemplateVm({
          firecrackerBin: deps.firecrackerBin,
          paths,
          vmstate: plan.vmstate,
          memFile: plan.memFile,
          hugePages: plan.hugePages,
          systemDrivePath: plan.systemDrivePath,
          placeholderPath: plan.placeholderPath,
          jail: findJail(plan),
          diskPath: resolve(paths.disk),
          ...nic,
          cgroup,
          diskReady: plan.diskReady,
          claim: plan.claim,
        });

        return toRunningVm(started);
      },
    },
  };
}

// the process that the record names, then the one the pid file names, then the oldest
function pickPrimary(pids: readonly number[], named: readonly (number | null | undefined)[]) {
  return named.find((pid) => pid !== null && pid !== undefined && pids.includes(pid)) ?? pids[0];
}

function toRunningVm(started: StartedVm): RunningVm {
  const { pid: _pid, ...running } = started;

  return running;
}
