import { resolve } from 'node:path';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { VmDriver } from '../../core/drivers/vm/types';
import { pickGuestNic } from '../../host-net/leases/pick-guest-nic';
import type { ImpCgroup } from '../backends/firecracker/cpu-cgroups';
import type { GroupIndex } from '../backends/firecracker/create-group-index';
import type { JailUser } from '../backends/firecracker/create-jails';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import type { VmHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { Group } from './create-group-finder';
import type { createLaunchSteps } from './create-launch-steps';
import { findSurvivor } from './find-survivor';
import { pickForkWakePlan } from './pick-fork-wake-plan';
import { pickRestorePlan } from './pick-restore-plan';
import { requireForkSandbox } from './require-fork-sandbox';
import { rethrowOutdatedAgentAsWrongGuest } from './rethrow-outdated-agent-as-wrong-guest';
import type { WakeDependencies } from './types';
import type { VmPlacement, VmWakes } from './vm-runtime';

interface VmWakesDeps {
  readonly launches: Pick<ReturnType<typeof createLaunchSteps>, 'steps' | 'runForCaller'>;
  readonly groups: Pick<GroupIndex, 'remove'>;
  readonly findGroup: (handle: VmHandle) => Group | null;
  readonly firecrackerBin: string;
  readonly findVmPaths: (impId: string) => ImpVmPaths;
  readonly findJail: (placement: VmPlacement) => JailUser | null;
  readonly describeFailure: VmRunner['describeFailure'];
  readonly templates: VmDriver['templates'];
  readonly wake: Pick<WakeDependencies, 'hasGrant' | 'limitGuestMemory'>;

  readonly cgroups: {
    // the cgroup that a launch takes: the one prepared for it, or a new one
    readonly take: (placement: VmPlacement) => ImpCgroup | null;

    // sets up the cgroup of a VM that already runs
    readonly setUpLive: (placement: VmPlacement, vmID: string) => ImpCgroup | null;
  };
}

export function createVmWakes(deps: Readonly<VmWakesDeps>): VmWakes {
  const steps = deps.launches.steps;

  // The cgroups that this process made, by VM ID. Recovery sets the cgroup of a VM up again.
  const cgroups = new Map<string, ImpCgroup | null>();

  const readFailure = (impID: string, error: unknown): Error => {
    const failure = deps.describeFailure(deps.findVmPaths(impID), error, 'wake');

    return new Error(`wake failed: ${failure.reason}\n${failure.logTail}`, { cause: error });
  };

  // the failure is read before the undo stops the VM, which removes what explains it
  const runStep = async <T>(impID: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw readFailure(impID, error);
    }
  };

  const removeRemains = async (vmID: string): Promise<void> => {
    const handle = buildFirecrackerHandle(vmID);
    const group = deps.findGroup(handle);

    if (group !== null) {
      await steps.stop(handle, { isGraceful: false, isRelaunching: true });

      deps.groups.remove(group.paths, group.record);
    }
  };

  return {
    launch: async (plan, lease, admit) => {
      const nic = pickGuestNic(lease);
      const jail = requireForkSandbox(plan, deps.findJail(plan), nic.netns);
      const cgroup = deps.cgroups.take(plan);

      cgroups.set(plan.vmId, cgroup);

      const lift = async () => {
        await deps.wake.limitGuestMemory(plan.impId, plan.vmId, undefined, true);

        cgroup?.liftLimit();
      };

      const liftsAfter = !deps.wake.hasGrant(plan.vmId);

      if (!liftsAfter && plan.template === null) {
        await lift();
      }

      try {
        const launched = await steps.launch(
          {
            vmId: plan.vmId,
            impId: plan.impId,
            firecrackerBin: deps.firecrackerBin,
            cgroup,
            jail,
            readOnlyFiles: [...plan.readOnlyFiles, plan.memory.vmstate, plan.memory.memFile],
            hasPageHandler: plan.hugePages === '2M',
            netns: nic.netns,
            ...pickRestorePlan(plan, plan.memory, deps.findVmPaths(plan.impId), nic).launch,
          },
          admit,
        );

        if (liftsAfter && plan.template === null) {
          await lift();
        }

        return launched;
      } catch (error) {
        cgroup?.applyLimit();

        // a launch that spawned and then failed, such as a page handler that did not start, left
        // processes that its undo cleans up, and the failure says why they failed; one that never
        // spawned left nothing
        const group = deps.findGroup(buildFirecrackerHandle(plan.vmId));

        throw group !== null && group.pid !== null ? readFailure(plan.impId, error) : error;
      }
    },
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    findVM: (vmID) => {
      const group = deps.findGroup(buildFirecrackerHandle(vmID));

      // the record of a stopped VM stays when its removal failed
      return group === null || group.record.stopped === true ? null : { pid: group.pid };
    },

    // The launch ends by writing the stage of the group, after the page handler started. A group
    // without one was cut before that, and a load through it would find no handler.
    removeUnfinishedLaunch: async (vmID) => {
      const group = deps.findGroup(buildFirecrackerHandle(vmID));

      if (group === null || group.record.stage !== undefined) {
        return false;
      }

      await removeRemains(vmID);

      return true;
    },
    removeRemains,
    liftLimit: async (placement) => {
      const cgroup = deps.cgroups.setUpLive(placement, placement.vmId);

      await deps.wake.limitGuestMemory(placement.impId, placement.vmId);

      cgroup?.liftLimit();
    },
    checkSandbox: (plan, lease) => {
      const group = deps.findGroup(buildFirecrackerHandle(plan.vmId));

      requireForkSandbox(plan, group?.record.jailUid, pickGuestNic(lease).netns);
    },
    loadMemory: async (plan, lease) => {
      // A guest in a namespace has its NIC on the namespace's tap, and an imp that woke from a host
      // tap before has the host tap's name in its snapshot.
      const nic = pickGuestNic(lease);

      await runStep(plan.impId, () =>
        steps.loadMemory(buildFirecrackerHandle(plan.vmId), {
          vmstate: plan.memory.vmstate,
          memFile: plan.memory.memFile,
          ...pickRestorePlan(plan, plan.memory, deps.findVmPaths(plan.impId), nic).load,
        }),
      );
    },

    // The memory of a fork names the source's disk, so the drive goes to the imp's own on every run
    // of the step, which a rerun after a cut patches again.
    resume: (plan) =>
      runStep(plan.impId, () =>
        steps.resume(
          buildFirecrackerHandle(plan.vmId),
          pickForkWakePlan(plan, deps.findVmPaths(plan.impId)).resume,
        ),
      ),
    applyLimit: async (placement) => {
      const cached = cgroups.get(placement.vmId);

      if (cached !== undefined) {
        cached?.applyLimit();

        return;
      }

      deps.cgroups.setUpLive(placement, placement.vmId)?.applyLimit();

      // the new setup sized the memory limit to the guest without what it held plugged
      await deps.wake.limitGuestMemory(placement.impId, placement.vmId);
    },
    waitForGuest: (plan) =>
      runStep(plan.impId, () =>
        steps.waitForGuest(buildFirecrackerHandle(plan.vmId), {
          kind: 'wake',
          hasPageHandler: plan.hugePages === '2M',
        }),
      ),
    waitForParkedGuest: (plan) =>
      runStep(plan.impId, () => steps.waitForParkedGuest(buildFirecrackerHandle(plan.vmId))),
    waitForClaimedGuest: (plan) =>
      runStep(plan.impId, () =>
        steps.waitForGuest(buildFirecrackerHandle(plan.vmId), { kind: 'claimed' }),
      ),
    claimGuest: async (plan, identity) => {
      try {
        return await runStep(plan.impId, () =>
          steps.claimGuest(buildFirecrackerHandle(plan.vmId), identity),
        );
      } catch (error) {
        return rethrowOutdatedAgentAsWrongGuest(error);
      }
    },
    claimParkedGuest: (plan, request) => {
      const templates = deps.templates;

      invariant(templates, 'a driver with no templates restored one');

      const disk = {
        path: resolve(deps.findVmPaths(plan.impId).disk),
        bytes: request.diskBytes,
      };

      return runStep(plan.impId, () => templates.claim(plan.vmId, disk, request.claim));
    },
    removeVM: async (vmID) => {
      const handle = buildFirecrackerHandle(vmID);
      const group = deps.findGroup(handle);

      if (group === null) {
        return;
      }

      try {
        await steps.stop(handle, { isGraceful: false });
      } catch (error) {
        // a stop that fails for any reason never proved the group gone, so the group may hold the
        // disk
        const survivor = findSurvivor(error);

        throw new VmSurvivedError(
          survivor?.pid ?? group.pid ?? 0,
          survivor?.message ?? getErrorMessage(error),
          vmID,
        );
      }

      deps.groups.remove(group.paths, group.record);

      // No VM is left to limit, and the next launch writes every limit again. A VM that a restart
      // cut has no cgroup here, and its removal sets none up.
      cgroups.get(vmID)?.applyLimit();
    },
    runForCaller: async (vmID, replacedVM, run) => {
      try {
        return await deps.launches.runForCaller(vmID, replacedVM, run);
      } finally {
        cgroups.delete(vmID);
      }
    },
  };
}
