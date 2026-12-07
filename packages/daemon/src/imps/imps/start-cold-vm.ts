import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import type { SlotLease } from '../../host-net/leases/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { HostLoad } from '../../platform/process/read-host-load';
import { VmSurvivedError } from '../../vm/imps-contract/vm-survived-error';
import { TemplateRestoreError } from '../../vm/runtime';
import type { HugePages } from '../../vm/runtime';
import type { RunningVm } from '../../vm/runtime/vm-runtime';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { buildPlacement } from './build-placement';
import { formatHostStall } from './format-host-stall';
import { formatTimings } from './format-timings';
import type { ImpHost, ImpVms } from './imp-context';
import type { LockedImp } from './imp-lock';

// The agent wants at least 32 bytes of seed for the guest's entropy pool.
const CLAIM_SEED_BYTES = 64;

interface ColdVmStart {
  readonly imp: LockedImp;
  readonly paths: ImpPaths;

  // the lease that the boot's setup ended with, whose link the guest gets
  readonly lease: SlotLease;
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
  const lease = start.lease;
  const link = lease.link;
  const hostSteps = start.hostSteps;

  // A template has no hot-plug region, so an elastic imp boots the kernel.
  const vmTemplates = context.vms.templates;

  const found =
    imp.maxMemoryMib > imp.memoryMib || vmTemplates === null
      ? null
      : await context.templates?.requestTemplate({
          vcpus: imp.vcpus,
          memoryMib: imp.memoryMib,
          hugePages: start.hugePages,
        });

  const requested = found ?? null;

  // The restored guest maps the template's memory until the imp's next sleep or stop commits, so
  // the imp holds the template. A template that is gone by now boots the kernel.
  const isHeld =
    requested === null ? false : (await context.templates?.hold(requested, imp.id)) === true;

  const template = isHeld ? requested : null;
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

  if (template !== null && vmTemplates !== null) {
    const restoredBefore = context.templates?.countRestored(template) ?? 0;

    try {
      const vm = await vmTemplates.restore(
        {
          ...buildPlacement(imp),
          vmstate: template.vmstate,
          memFile: template.memFile,
          hugePages: template.hugePages,
          systemDrivePath: template.systemDrivePath,
          placeholderPath: template.placeholderPath,
          diskReady: diskBytes,
          claim: {
            id: imp.id,
            hostname: imp.name,
            ip: link.ip,
            gw: link.gateway,
            ip6: link.ip6,
            gw6: link.gateway6,
            dns: context.config.dns,
            mac: link.mac,
            seed: randomBytes(CLAIM_SEED_BYTES),
            isIdentityReset: imp.isIdentityResetPending,
          },
        },
        lease,
      );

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
      // a VM that will not die may hold the disk, so no kernel boots beside it
      if (error instanceof VmSurvivedError) {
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

      const fault = error instanceof TemplateRestoreError ? error.fault : null;

      await context.templates?.reportFailure(template, { fault, restoredBefore });
    }
  }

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

function formatGuestSteps(steps: Readonly<Record<string, number>> | undefined): string {
  return steps === undefined || Object.keys(steps).length === 0
    ? ''
    : `; guest ${formatTimings(steps)}`;
}
