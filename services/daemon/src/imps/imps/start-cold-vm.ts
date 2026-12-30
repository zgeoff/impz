import { statSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { HeldRecord } from '../../core/turns/types';
import type { SlotLease } from '../../host-net/leases/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HostLoad } from '../../platform/process/read-host-load';
import { buildVmId } from '../../vm/imps-contract/vm-handle';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import type { HugePages } from '../../vm/runtime';
import { findSurvivor } from '../../vm/runtime/find-survivor';
import type { BootParent } from '../../vm/runtime/types';
import { UnusableMemoryError } from '../../vm/runtime/unusable-memory-error';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { TemplateFiles } from '../../vm/templates/boot-templates';
import { buildPlacement } from './build-placement';
import { formatHostStall } from './format-host-stall';
import { formatTimings } from './format-timings';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';
import { pickTemplateFault } from './pick-template-fault';

interface ColdVmStart {
  readonly vmId: string;
  readonly parent?: BootParent;
  readonly replacedVM?: string;
  readonly imp: HeldRecord;
  readonly paths: ImpPaths;

  // the lease that the boot's setup ended with, whose link the guest gets: a `claiming` one for a
  // template, an `open` one for the kernel
  readonly lease: SlotLease;

  // the boot template that the imp holds, or null to boot the kernel
  readonly template: TemplateFiles | null;

  // the kernel's lease, for a boot after a template that failed
  readonly admitKernel: (vmID: string) => Promise<HugePages>;
  readonly setUpKernelLease: () => Promise<SlotLease>;

  // runs a restore in a slot of the pool that bounds how many read their memory at once
  readonly runRestore: <T>(restore: () => Promise<T>) => Promise<T>;

  readonly hugePages: HugePages;

  readonly hostSteps: Readonly<Record<string, number>>;
  readonly loadBefore: HostLoad | null;
  readonly diskReady: Promise<unknown>;
}

export async function startColdVm(
  context: ImpHost & ImpVms & ImpMemory,
  start: Readonly<ColdVmStart>,
): Promise<RunningVm> {
  const imp = start.imp;
  const paths = start.paths;
  const hostSteps = start.hostSteps;
  const template = start.template;

  // The cgroup keeps a plugged size from before a sleep, which a fresh
  // guest that holds nothing plugged must not inherit.
  try {
    context.host.memoryLimit?.setGuestMib(imp.id, imp.memoryMib, start.vmId, true);
  } catch (error) {
    if (template !== null) {
      await context.templates?.release(template, imp.id).catch((releaseError: unknown) => {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .warning('memory limit failed: {reason}; could not release the boot template: {error}', {
            reason: getErrorMessage(error),
            error: getErrorMessage(releaseError),
          });
      });
    }

    throw error;
  }

  const disk = { isFailed: false };

  const readDiskBytes = async () => {
    try {
      await start.diskReady;
    } catch (error) {
      disk.isFailed = true;
      throw error;
    }

    return statSync(paths.disk).size;
  };

  const diskBytes = readDiskBytes();

  ignoreRejection(diskBytes, 'the boot awaits the same promise');

  if (template !== null) {
    const restoredBefore = context.templates?.countRestored(template) ?? 0;

    try {
      const vm = await runHeldRestore(context, start, template, diskBytes);

      context.templates?.reportRestored(template);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('restored boot template {key} as VM {vmId} {timings}{guestSteps}{hostStall}', {
          key: template.key.slice(0, 12),
          vmId: vm.handle.vmId,
          timings: formatTimings({ ...hostSteps, ...vm.timings }),
          guestSteps: formatGuestSteps(vm.guestSteps),
          hostStall: formatHostStall(start.loadBefore, context.host.hostLoad?.read() ?? null),
        });

      return { ...vm, restoredFrom: 'template' };
    } catch (error) {
      // Only a restore that the runtime gave up on boots the kernel. Any other error, such as a VM
      // that will not die, a lease that is lost or a database that fails, may leave the restored
      // guest holding the disk, and a lost lease is not the template's fault.
      if (!(error instanceof UnusableMemoryError)) {
        throw error;
      }

      if (disk.isFailed) {
        await diskBytes;
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('boot template {key} failed, booting the kernel: {error}', {
          key: template.key.slice(0, 12),
          error: getErrorMessage(error),
        });

      await context.templates?.reportFailure(template, {
        fault: pickTemplateFault(error.failedStep),
        restoredBefore,
      });
    }
  }

  const vmID = template === null ? start.vmId : buildVmId();
  const pages = template === null ? start.hugePages : await start.admitKernel(vmID);
  let vm: RunningVm;

  try {
    // A replacement may open the claiming lease once it has a grant.
    const lease = template === null ? start.lease : await start.setUpKernelLease();

    // the boot launches while the disk is made, and its configure step waits for the disk
    vm = await context.vms.bootVm(
      {
        ...buildPlacement(imp),
        vmId: vmID,
        ...(start.parent && { parent: start.parent }),
        ...(start.replacedVM !== undefined && { replacedVM: start.replacedVM }),
        arch: context.identity.arch,
        kernelPath: context.config.kernelPath,
        systemDrivePath: context.identity.systemDrivePath,
        hostname: imp.name,
        vcpus: imp.vcpus,
        maxMemoryMib: imp.maxMemoryMib,
        hugePages: pages,
        dns: context.config.dns,
        isIdentityReset: imp.isIdentityResetPending,
        diskReady: diskBytes,
      },
      lease,
    );
  } catch (error) {
    // a VM that will not die may hold the disk, and the row must name it for the next stop
    if (error instanceof VmSurvivedError) {
      throw error;
    }

    if (!context.admission.cancelStart(vmID)) {
      if (context.vms.probeVmGone(imp.id, vmID)) {
        context.admission.release(vmID);
      } else {
        throw new VmSurvivedError(0, `Cannot confirm exit after booting VM ${vmID}`, vmID);
      }
    }

    // the disk's own error, as the boot reports it when the disk is what failed
    if (disk.isFailed) {
      await diskBytes;
    }

    throw error;
  }

  getImpdLogger('imps')
    .with({ imp: imp.name })
    .info('booted VM {vmId} {timings}{guestSteps}{hostStall}', {
      vmId: vm.handle.vmId,
      timings: formatTimings({ ...hostSteps, ...vm.timings }),
      guestSteps: formatGuestSteps(vm.guestSteps),
      hostStall: formatHostStall(start.loadBefore, context.host.hostLoad?.read() ?? null),
    });

  return vm;
}

// The imp holds the template while a restored guest maps its memory. A restore that throws with no
// VM of it alive lets the hold go, whatever it failed on, before the caller boots the kernel or ends
// the start. A VM that survived its stop still maps the memory, and the stop that ends it lets go.
async function runHeldRestore(
  context: ImpHost & ImpVms & ImpMemory,
  start: Readonly<ColdVmStart>,
  template: Readonly<TemplateFiles>,
  diskBytes: Promise<number>,
): Promise<RunningVm> {
  try {
    return await start.runRestore(() => restoreTemplate(context, start, template, diskBytes));
  } catch (error) {
    if (findSurvivor(error) !== null) {
      throw error;
    }

    if (!context.admission.cancelStart(start.vmId)) {
      if (!context.vms.probeVmGone(start.imp.id, start.vmId)) {
        throw new VmSurvivedError(
          0,
          'Cannot confirm exit after restoring a boot template',
          start.vmId,
        );
      }

      context.admission.release(start.vmId);
    }

    await context.templates?.release(template, start.imp.id).catch((releaseError: unknown) => {
      throw new AggregateError(
        [error, releaseError],
        `${getErrorMessage(error)}; the hold on the template did not go: ${getErrorMessage(releaseError)}`,
        { cause: error },
      );
    });

    throw error;
  }
}

// Restores the template through the runtime's wake, which fails on a template that cannot restore
// and leaves the kernel's boot to the caller. The imp's row is the caller's to write.
async function restoreTemplate(
  context: ImpHost & ImpVms,
  start: Readonly<ColdVmStart>,
  template: Readonly<TemplateFiles>,
  diskBytes: Promise<number>,
): Promise<RunningVm> {
  const imp = start.imp;

  const outcome = await context.vms.wakeVm({
    vmId: start.vmId,
    ...buildPlacement(imp),
    ...(start.parent && { parent: start.parent }),
    readOnlyFiles: [template.systemDrivePath],
    hugePages: template.hugePages,
    memory: undefined,
    memoryFiles: { artifactId: null, vmstate: template.vmstate, memFile: template.memFile },
    onUnusableMemory: 'fail',
    expectedAgentVersion: undefined,
    claim: {
      kind: 'template',
      hostname: imp.name,
      dns: [...context.config.dns],
      isIdentityReset: imp.isIdentityResetPending,
    },
    template: {
      placeholderPath: template.placeholderPath,
      diskReady: diskBytes,
      ...(start.replacedVM !== undefined && { replacedVM: start.replacedVM }),
    },

    // the cold boot admitted the imp's RAM already
    setUpLease: () => Promise.resolve(start.lease),
    bootFresh: () => Promise.reject(new Error('a boot template restore boots nothing fresh')),
  });

  invariant(outcome.kind === 'restored', 'a restore that may not fall back restored or threw');

  return outcome.vm;
}

function formatGuestSteps(steps: Readonly<Record<string, number>> | undefined): string {
  return steps === undefined || Object.keys(steps).length === 0
    ? ''
    : `; guest ${formatTimings(steps)}`;
}
