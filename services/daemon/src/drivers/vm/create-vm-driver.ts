import type { VmTemplates } from '../../core/drivers/vm/types';
import { createVsockDial } from '../../vm/backends/firecracker/create-vsock-dial';
import { isPossibleImpVm } from '../../vm/backends/firecracker/start-firecracker';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { createGroupFinder } from '../../vm/runtime/create-group-finder';
import { findSurvivor } from '../../vm/runtime/find-survivor';
import type { RuntimeDriver, VmStepsDeps } from '../../vm/runtime/vm-steps';
import { createVmSteps } from './create-vm-steps';
import { scanVms } from './scan-vms';

export function createVmDriver(
  deps: Readonly<VmStepsDeps>,
  buildTemplate: VmTemplates['build'],
): RuntimeDriver {
  const runner = deps.runner;
  const finder = createGroupFinder(deps);
  const steps = createVmSteps(deps);

  const scan = (strict = false) => {
    const mode = strict ? 'strict' : 'recovery';

    return scanVms(deps, mode);
  };

  const stopVm: RuntimeDriver['stopVm'] = async (handle, options) => {
    const group = finder.findGroup(handle);

    if (group === null) {
      const current = scan(true);
      const impID = options.impID;

      // The handle names no imp. Unless the caller does, any stray on its own imp's socket may be
      // this VM.
      const isPossible = current.strays.some((stray) => {
        if (impID === undefined) {
          return !stray.isForeign;
        }

        const socket = deps.findVmPaths(impID).apiSocket;

        return stray.apiSocket === socket
          ? !stray.isForeign
          : isPossibleImpVm(stray, impID, socket);
      });

      if (isPossible || current.vms.some((vm) => vm.vmID === handle.vmId)) {
        throw new VmSurvivedError(0, 'cannot exclude an unrecorded VM', handle.vmId);
      }

      return;
    }

    await steps.stop(handle, options);

    if (finder.findGroup(handle) !== null) {
      await runner.removeJail(group.paths);

      if (finder.findGroup(handle) !== null) {
        deps.groups.remove(group.paths, group.record);
      }
    }
  };

  return {
    steps,
    scan,
    listVMs: () => Promise.try(() => scan(true).vms),
    listMemoryVMs: () => Promise.try(() => scanVms(deps, 'memory').vms),
    inspect: (vmID) => steps.inspect(buildFirecrackerHandle(vmID)),
    templates: {
      build: buildTemplate,
      claim: (vmID, disk, identity) =>
        Promise.try(() => {
          const group = finder.requireLiveGroup(buildFirecrackerHandle(vmID));

          return runner.claimParkedGuest(group.record, group.paths, {
            claim: identity,
            diskPath: disk.path,
            diskBytes: disk.bytes,
          });
        }),
    },
    pause: (vmID) => steps.pause(buildFirecrackerHandle(vmID)),
    resume: (vmID) => steps.resume(buildFirecrackerHandle(vmID)),
    stopVm,
    stop: async (vmID, options) => {
      try {
        await stopVm(buildFirecrackerHandle(vmID), options);

        return 'stopped';
      } catch (error) {
        if (findSurvivor(error) !== null) {
          return 'survived';
        }

        throw error;
      }
    },
    dialAgent: (handle) => ({
      connect: (port, signal) =>
        Promise.try(() =>
          createVsockDial(finder.requireLiveGroup(handle).paths).connect(port, signal),
        ),
    }),
    growDisk: async (handle, bytes) => {
      await runner.growDrive(finder.requireLiveGroup(handle).paths, bytes);
    },
    hotplug: {
      readGuestMemory: (handle) =>
        Promise.try(() => runner.readGuestMemory(finder.requireLiveGroup(handle).paths)),
      requestPluggedMib: (handle, mib) =>
        Promise.try(() => runner.requestPluggedMib(finder.requireLiveGroup(handle).paths, mib)),
    },
  };
}
