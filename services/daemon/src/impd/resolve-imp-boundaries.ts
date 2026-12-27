import { createHostFaultReader } from '../drivers/host/create-host-fault-reader';
import { readGuestNetBytes } from '../host-net/net/read-guest-net-bytes';
import { growFilesystem } from '../imps/imps/grow-disk-file';
import { HOST_TAINT_PATH, createKernelOopsWatch } from '../imps/imps/kernel-oops-watch';
import type { CommandRunner } from '../platform/process/command-runner';
import { probeTransparentHugePages } from '../vm/backends/firecracker/probe-transparent-huge-pages';
import { probeUffdDevice } from '../vm/backends/firecracker/probe-uffd-device';
import type { ImpBoundaries } from './impd-deps';

export function resolveImpBoundaries(
  boundaries: Readonly<ImpBoundaries>,
  now: () => number,
  run: CommandRunner,
) {
  const kernelOops = boundaries.kernelOops ?? createKernelOopsWatch(HOST_TAINT_PATH, now);
  const faults = createHostFaultReader(kernelOops);

  return {
    probeUffdDevice: boundaries.probeUffdDevice ?? (() => probeUffdDevice()),
    probeTransparentHugePages:
      boundaries.probeTransparentHugePages ?? (() => probeTransparentHugePages()),
    growFilesystem: boundaries.growFilesystem ?? ((disk) => growFilesystem(disk, run)),
    sleep: boundaries.sleep ?? Bun.sleep,
    sleepTiming: boundaries.sleepTiming ?? { now: () => performance.now(), sleep: Bun.sleep },
    kernelOops: faults.kernelOops,
    readNetBytes: boundaries.readNetBytes ?? ((tap: string) => readGuestNetBytes(tap)),
    ...(boundaries.openTap !== undefined && { openTap: boundaries.openTap }),
    ...(boundaries.createLog !== undefined && { createLog: boundaries.createLog }),
    ...(boundaries.execStartTimer !== undefined && {
      execStartTimer: boundaries.execStartTimer,
    }),
  };
}
