import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { Reidentity } from '../agent-client/send-agent-request';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser, ScratchFile } from '../backends/firecracker/create-jails';
import { readGroupRecord } from '../backends/firecracker/group-record';
import { isImpVm } from '../backends/firecracker/start-firecracker';
import type {
  BootConfig,
  GuestExpectation,
  GuestReady,
  LoadPlan,
  MemoryBase,
  ParkedClaim,
  ParkedGuest,
  ReidentifiedGuest,
  ResumeOptions,
  StepTimings,
} from '../backends/firecracker/types';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { SnapshotPaths } from '../storage/build-imp-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import { createGroupFinder } from './create-group-finder';
import type { Group } from './create-group-finder';
import { pickPhase } from './pick-phase';
import { STATE_WAIT_MS, readStateWithin } from './read-state-within';
import type { VmPhase } from './vm-runtime';

interface VmLaunchPlan {
  readonly vmId: string;
  readonly impId: string;
  readonly firecrackerBin: string;
  readonly cgroup: ImpCgroup | null;
  readonly jail: JailUser | null;
  readonly readOnlyFiles: readonly string[];
  readonly hasPageHandler: boolean;
  readonly purpose: 'boot' | 'wake' | 'restore';
  readonly netns?: string | null;

  // the drive file that the memory a wake restores names, which is another imp's
  readonly scratchDisk?: ScratchFile;

  // a boot template's restore: its placeholder drive, and the template's memory file
  readonly template?: { readonly placeholderPath: string; readonly memFile: string };

  // the memory that a wake restores, which its page handler serves and its jail's owner reaches
  readonly memory?: { readonly vmstate: string; readonly memFile: string };
}

interface StopOptions {
  readonly isGraceful: boolean;
  readonly keepOutcome?: boolean;
}

// The steps that boot, wake and sleep run, each on one VM. Only the lifecycle operations in
// vm/runtime call them, and an import zone fails any import of this file from outside vm/runtime.
export interface VmSteps {
  readonly launch: (plan: VmLaunchPlan) => Promise<StepTimings>;

  // a pure read
  readonly inspect: (handle: VmHandle) => Promise<VmPhase>;
  readonly configureBoot: (handle: VmHandle, config: BootConfig) => Promise<void>;
  readonly loadMemory: (handle: VmHandle, plan: LoadPlan) => Promise<void>;

  // Starts a launched VM or resumes a loaded or paused one; does nothing for one that runs. With a
  // disk path, the root drive is patched to it before the guest runs.
  readonly resume: (handle: VmHandle, options?: ResumeOptions) => Promise<void>;
  readonly waitForGuest: (handle: VmHandle, expect: GuestExpectation) => Promise<GuestReady>;

  // waits for a restored boot template's parked agent, and sends it no `resumed`
  readonly waitForParkedGuest: (handle: VmHandle) => Promise<ParkedGuest>;

  // sends the guest its new identity, then pings it: the boot ID of the answer and the one the ping
  // reports after. The caller judges them. Safe to send again: the agent answers a repeated claim
  // ID with its first answer.
  readonly claimGuest: (handle: VmHandle, identity: Reidentity) => Promise<ReidentifiedGuest>;

  // Gives a parked boot template its disk and its identity: the drive moves to the disk, and the
  // claim goes to the agent. Not safe to send again, because the agent claims once.
  readonly claimParkedGuest: (
    handle: VmHandle,
    request: Readonly<ParkedClaim>,
  ) => Promise<StepTimings>;

  // refuses a VM whose page handler is gone, and changes nothing
  readonly checkMemory: (handle: VmHandle) => Promise<void>;

  // whether a snapshot of the VM resets the dirty page log that its next diff needs
  readonly readDirtyTracking: (handle: VmHandle) => Promise<boolean>;

  // makes the files of the snapshot and copies its base into them, while the guest runs
  readonly copyMemoryBase: (
    handle: VmHandle,
    target: SnapshotPaths,
    cloneBase: (() => Promise<void>) | null,
  ) => Promise<MemoryBase>;
  readonly pause: (handle: VmHandle) => Promise<void>;

  // snapshots the paused VM into the files that copyMemoryBase made
  readonly writeMemory: (
    handle: VmHandle,
    target: SnapshotPaths,
    snapshotType: MemoryBase['snapshotType'],
  ) => Promise<void>;

  // Sets the files of the snapshot up and flushes them, and leaves the VM's sockets alone. The
  // files take the group `gid`, which is the jail group of the imp that restores them.
  readonly finishMemory: (
    handle: VmHandle,
    target: SnapshotPaths,
    gid?: number,
  ) => Promise<StepTimings>;

  // puts the snapshot in place of the target, once stop has ended the VM
  readonly commitMemory: (handle: VmHandle, target: SnapshotPaths) => Promise<StepTimings>;

  // stops every process of the group; leaves its jail and its record to the caller. Throws
  // VmSurvivedError when a process survives
  readonly stop: (handle: VmHandle, options: StopOptions) => Promise<void>;
}

export interface VmStepsDeps {
  readonly runner: VmRunner;
  readonly groups: GroupIndex;
  readonly findVmPaths: (impId: string) => ImpVmPaths;

  // a launch makes the VM's run directory first
  readonly prepareLaunchPaths: (impId: string) => ImpVmPaths;
  readonly stateWaitMs?: number;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
}

export function createVmSteps(deps: Readonly<VmStepsDeps>): VmSteps {
  const runner = deps.runner;
  const stateWaitMs = deps.stateWaitMs ?? STATE_WAIT_MS;
  const finder = createGroupFinder(deps);
  const requireGroup = finder.requireGroup;

  // The processes of the imp's own socket that its record does not name. A stop of one leaves the
  // mounts of the VM that the record names.
  const listStrays = (group: Group): number[] =>
    runner
      .listVms()
      .filter(
        (vm) =>
          vm.apiSocket === group.paths.apiSocket &&
          vm.pid !== group.pid &&
          isImpVm(vm.owner, group.record.impId, group.record.jailUid),
      )
      .map((vm) => vm.pid);

  return {
    launch: async (plan) => {
      const { impId, memory, ...rest } = plan;

      const launched = await runner.launch({
        ...rest,
        paths: { ...deps.prepareLaunchPaths(impId), ...memory },
      });

      return launched.timings;
    },
    inspect: async (handle) => {
      const group = finder.findGroup(handle);

      if (group === null || !finder.probeGroupVm(group)) {
        return 'gone';
      }

      const state = await readStateWithin(runner, group.paths, stateWaitMs, deps.clock);

      // the process can exit while the read waits on it
      if (state === null && !finder.probeGroupVm(group)) {
        return 'gone';
      }

      const phase = pickPhase(state);

      return phase === 'paused' && group.record.stage === 'loaded' ? 'loaded' : phase;
    },
    configureBoot: (handle, config) => {
      const group = requireGroup(handle);

      return runner.configureBoot(group.record, group.paths, config);
    },
    loadMemory: (handle, plan) => {
      const group = requireGroup(handle);

      return runner.loadMemory(group.record, group.paths, plan);
    },
    resume: (handle, options) => {
      const group = requireGroup(handle);

      return runner.resume(group.record, group.paths, options);
    },
    waitForGuest: (handle, expect) => {
      const group = requireGroup(handle);

      return runner.waitForGuest(group.record, group.paths, expect);
    },
    waitForParkedGuest: (handle) => {
      const group = requireGroup(handle);

      return runner.waitForParkedGuest(group.paths);
    },
    claimGuest: (handle, identity) => {
      const group = requireGroup(handle);

      return runner.reidentifyGuest(group.paths, identity);
    },
    claimParkedGuest: (handle, request) => {
      const group = requireGroup(handle);

      return runner.claimParkedGuest(group.record, group.paths, request);
    },
    checkMemory: (handle) => {
      const group = requireGroup(handle);

      runner.checkMemory(group.paths);

      return Promise.resolve();
    },
    readDirtyTracking: (handle) => {
      const group = requireGroup(handle);

      return runner.readDirtyTracking(group.paths);
    },
    copyMemoryBase: (handle, target, cloneBase) => {
      const group = requireGroup(handle);

      return runner.copyMemoryBase(group.paths, target, cloneBase);
    },
    pause: (handle) => {
      const group = requireGroup(handle);

      return runner.pause(group.record, group.paths);
    },
    writeMemory: (handle, target, snapshotType) => {
      const group = requireGroup(handle);

      return runner.writeMemory(group.paths, target, snapshotType);
    },
    finishMemory: (handle, target, gid) => {
      const group = requireGroup(handle);

      return runner.finishMemory(group.paths, target, gid);
    },
    commitMemory: (handle, target) => {
      const group = requireGroup(handle);

      return runner.commitMemory(group.paths, target);
    },
    stop: async (handle, options) => {
      const group = finder.findGroup(handle);

      if (group === null) {
        return;
      }

      const failures: unknown[] = [];

      const collectFailure = (error: unknown): void => {
        failures.push(error);
      };

      // every process gets its stop, so one survivor leaves no other process of the group running
      for (const stray of listStrays(group)) {
        await runner.stopVm(stray, group.paths, options.isGraceful, true).catch(collectFailure);
      }

      // a recycled pid that a jail forged is alive, but it is not this imp's VM, and its stop
      // would kill another jail's process
      if (group.pid !== null && finder.probeGroupVm(group)) {
        try {
          const outcome = await runner.stopVm(group.pid, group.paths, options.isGraceful);

          const stopped = match(outcome ?? null)
            .with('gone', () => false)
            .with(null, () => true)
            .exhaustive();

          if (options.keepOutcome === true && !options.isGraceful && stopped) {
            const current = readGroupRecord(group.paths);

            if (
              current?.vmId === handle.vmId &&
              current.vmm?.pid === group.pid &&
              current.vmm.startTicks === group.startTicks
            ) {
              deps.groups.write(group.paths, { ...current, stopped: true });
            }
          }
        } catch (error) {
          collectFailure(error);
        }
      } else {
        await runner.releaseVm(group.paths).catch(collectFailure);
      }

      // a survivor outranks the other failures: the caller must not boot a second VM on its disk
      if (failures.length > 0) {
        throw failures.find((failure) => failure instanceof VmSurvivedError) ?? failures[0];
      }
    },
  };
}
