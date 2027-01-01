import { rmSync } from 'node:fs';
import type { VmPlacement, VmSleeps } from '../../core/drivers/vm/types';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import type { CpuCgroups, ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { ImpVmPaths } from '../storage/vm-paths';
import { baseLostFile } from './base-lost-file';
import type { createGroupFinder } from './create-group-finder';
import { readBaseLost } from './read-base-lost';
import { removeDeadGroup } from './remove-dead-group';
import { snapshotTypeFile } from './snapshot-type-file';
import type { VmSteps } from './vm-steps';

interface VmSleepsDeps {
  readonly steps: Pick<
    VmSteps,
    | 'checkMemory'
    | 'commitMemory'
    | 'createMemoryFiles'
    | 'finishMemory'
    | 'inspect'
    | 'pause'
    | 'readDirtyTracking'
    | 'resume'
    | 'writeMemory'
  >;
  readonly runner: Pick<VmRunner, 'removeJail'>;
  readonly groups: GroupIndex;
  readonly finder: Pick<
    ReturnType<typeof createGroupFinder>,
    'findGroup' | 'probeSharedSocket' | 'requireGroup'
  >;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly cgroups: Pick<CpuCgroups, 'remove'>;
  readonly closeStreams: VmSleeps['closeStreams'];

  // sets up the cgroup of a VM that already runs
  readonly setUpLiveCgroup: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
}

export function createVmSleeps(deps: Readonly<VmSleepsDeps>): VmSleeps {
  const steps = deps.steps;

  // The cgroups of the sleeps whose caller waits, by VM ID. A sleep that a restart cut sets the
  // cgroup up again at each step that needs it.
  const cgroups = new Map<string, ImpCgroup | null>();

  const takeCgroup = (vm: Parameters<VmSleeps['applyLimit']>[0]): ImpCgroup | null => {
    const held = cgroups.get(vm.vmId);

    return held === undefined ? deps.setUpLiveCgroup(vm, vm.vmId) : held;
  };

  return {
    requireProcess: (vmID) => {
      const group = deps.finder.requireGroup(buildFirecrackerHandle(vmID));

      if (group.pid === null) {
        throw new Error(`VM ${vmID} has no firecracker process`);
      }

      return group.pid;
    },
    setupCgroup: (vm) => {
      cgroups.set(vm.vmId, deps.setUpLiveCgroup(vm, vm.vmId));
    },
    forgetCgroup: (vmID) => {
      cgroups.delete(vmID);
    },
    checkMemory: (vmID) => steps.checkMemory(buildFirecrackerHandle(vmID)),
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    liftLimits: (vm) => {
      const cgroup = takeCgroup(vm);

      cgroup?.liftLimit();
      cgroup?.liftMemoryLimit();
    },
    applyLimit: (vm) => {
      takeCgroup(vm)?.applyLimit();
    },
    createMemoryFiles: async (vm, target, base) => {
      const handle = buildFirecrackerHandle(vm.vmId);

      // a snapshot that failed late may have cleared the dirty page log, so the guest has no memory
      // to build a diff on
      const isBaseLost = await readBaseLost(
        steps,
        handle,
        deps.findVmPaths(vm.impId).snapshotDir,
        base,
      );

      // A restart can cut this or the copy of the base, which leaves a file that no diff can build
      // on. So the type is a full one before the files change, and until that copy lands.
      snapshotTypeFile.write(target, 'Full');

      const plan = await steps.createMemoryFiles(handle, target);

      if (!plan.isOnBase) {
        snapshotTypeFile.write(target, plan.type);

        return plan;
      }

      return base === null || isBaseLost ? { type: 'Full', isOnBase: false } : plan;
    },
    useMemoryBase: (target) => {
      snapshotTypeFile.write(target, 'Diff');
    },
    pause: (vmID) => steps.pause(buildFirecrackerHandle(vmID)),
    resume: (vmID) => steps.resume(buildFirecrackerHandle(vmID)),
    probeSharedSocket: (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      return group !== null && deps.finder.probeSharedSocket(group.pid, group.paths);
    },
    writeMemory: async (vmID, target) => {
      const type = snapshotTypeFile.read(target);

      if (type === null) {
        throw new Error('the type of the snapshot is lost');
      }

      await steps.writeMemory(buildFirecrackerHandle(vmID), target, type);
    },
    readDirtyTracking: (vmID) => steps.readDirtyTracking(buildFirecrackerHandle(vmID)),
    loseBase: (impID, artifactId) => {
      baseLostFile.write(deps.findVmPaths(impID).snapshotDir, artifactId);
    },
    finishMemory: async (vmID, target) => {
      const timings = await steps.finishMemory(buildFirecrackerHandle(vmID), target);

      snapshotTypeFile.remove(target);

      return timings;
    },
    closeStreams: deps.closeStreams,
    commitMemory: async (vmID, target, stoppedImpID) => {
      const timings = await steps.commitMemory(buildFirecrackerHandle(vmID), target, stoppedImpID);

      snapshotTypeFile.remove(target);

      return timings;
    },
    removeFiles: (target) => {
      for (const file of [target.vmstate, target.memFile]) {
        rmSync(file, { force: true });
        rmSync(`${file}.new`, { force: true });
      }

      snapshotTypeFile.remove(target);
    },
    removeGroup: async (vmID) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vmID));

      if (group !== null) {
        await removeDeadGroup(deps, group.record, group.paths);
      }
    },
    removeStoppedVM: async (vm) => {
      const group = deps.finder.findGroup(buildFirecrackerHandle(vm.vmId));

      if (group !== null) {
        await deps.runner.removeJail(group.paths);

        deps.groups.remove(group.paths, group.record);
      }

      await deps.cgroups.remove(vm.impId);
    },
  };
}
