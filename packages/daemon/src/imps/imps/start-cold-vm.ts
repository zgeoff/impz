import { statSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { SlotLease } from '../../host-net/leases/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HostLoad } from '../../platform/process/read-host-load';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import type { HugePages } from '../../vm/runtime';
import { LeaseLostError } from '../../vm/runtime/lease-lost-error';
import { UnusableMemoryError } from '../../vm/runtime/unusable-memory-error';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { TemplateFiles } from '../../vm/templates/boot-templates';
import { buildPlacement } from './build-placement';
import { formatHostStall } from './format-host-stall';
import { formatTimings } from './format-timings';
import type { ImpHost, ImpVms } from './imp-context';
import type { LockedImp } from './imp-lock';
import { pickTemplateFault } from './pick-template-fault';

interface ColdVmStart {
  readonly imp: LockedImp;
  readonly paths: ImpPaths;

  // the lease that the boot's setup ended with, whose link the guest gets: a `claiming` one for a
  // template, an `open` one for the kernel
  readonly lease: SlotLease;

  // the boot template that the imp holds, or null to boot the kernel
  readonly template: TemplateFiles | null;

  // the kernel's lease, for a boot after a template that failed
  readonly setUpKernelLease: () => Promise<SlotLease>;

  // runs a restore in a slot of the pool that bounds how many read their memory at once
  readonly runRestore: <T>(restore: () => Promise<T>) => Promise<T>;

  readonly hugePages: HugePages;

  readonly hostSteps: Readonly<Record<string, number>>;
  readonly loadBefore: HostLoad | null;
  readonly diskReady: Promise<unknown>;
}

export async function startColdVm(
  context: ImpHost & ImpVms,
  start: Readonly<ColdVmStart>,
): Promise<RunningVm> {
  const imp = start.imp;
  const paths = start.paths;
  const hostSteps = start.hostSteps;
  const template = start.template;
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

  void Promise.allSettled([diskBytes]);

  if (template !== null) {
    const restoredBefore = context.templates?.countRestored(template) ?? 0;

    try {
      const vm = await start.runRestore(() => restoreTemplate(context, start, template, diskBytes));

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

      return vm;
    } catch (error) {
      // a VM that will not die may hold the disk, so no kernel boots beside it, and a lease that is
      // lost is not the template's fault
      if (error instanceof VmSurvivedError || error instanceof LeaseLostError) {
        throw error;
      }

      // the restored guest is gone whether or not the disk failed, so the imp lets the template go
      // before the disk's own error ends the start
      await context.templates?.release(template, imp.id);

      if (disk.isFailed) {
        await diskBytes;
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('boot template {key} failed, booting the kernel: {error}', {
          key: template.key.slice(0, 12),
          error: getErrorMessage(error),
        });

      const failedStep = error instanceof UnusableMemoryError ? error.failedStep : null;

      await context.templates?.reportFailure(template, {
        fault: pickTemplateFault(failedStep),
        restoredBefore,
      });
    }
  }

  // a restore that failed left a claiming lease, which a kernel's boot replaces
  const lease = template === null ? start.lease : await start.setUpKernelLease();

  // the boot launches while the disk is made, and its configure step waits for the disk
  const vm = await context.vms
    .bootVm(
      {
        ...buildPlacement(imp),
        arch: context.identity.arch,
        kernelPath: context.config.kernelPath,
        systemDrivePath: context.identity.systemDrivePath,
        hostname: imp.name,
        vcpus: imp.vcpus,
        maxMemoryMib: imp.maxMemoryMib,
        hugePages: start.hugePages,
        dns: context.config.dns,
        isIdentityReset: imp.isIdentityResetPending,
        diskReady: diskBytes,
      },
      lease,
    )
    .catch(async (error: unknown) => {
      // a VM that will not die may hold the disk, and the row must name it for the next stop
      if (error instanceof VmSurvivedError) {
        throw error;
      }

      // the disk's own error, as the boot reports it when the disk is what failed
      if (disk.isFailed) {
        await diskBytes;
      }

      throw error;
    });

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
    ...buildPlacement(imp),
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
    template: { placeholderPath: template.placeholderPath, diskReady: diskBytes },

    // the cold boot admitted the imp's RAM already
    admit: () => Promise.resolve({ kind: 'admitted' }),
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
