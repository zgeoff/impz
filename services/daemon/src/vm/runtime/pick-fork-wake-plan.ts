import type { WakePlan } from '../../core/drivers/vm/types';
import type { ScratchFile } from '../backends/firecracker/create-jails';
import type { ResumeOptions } from '../backends/firecracker/types';
import type { ImpVmPaths } from '../storage/vm-paths';

interface ForkWakePlan {
  // for the launch: the empty file that the jail holds at the path of the source's disk, sized like
  // the imp's own
  readonly launch: { readonly scratchDisk?: ScratchFile };

  // for the resume: the drive goes to the imp's own disk before the guest runs
  readonly resume: ResumeOptions | undefined;
}

// a memory fork's memory names the source's disk
export function pickForkWakePlan(
  params: Pick<WakePlan, 'fork'>,
  paths: Pick<ImpVmPaths, 'disk'>,
): ForkWakePlan {
  if (params.fork === null) {
    return { launch: {}, resume: undefined };
  }

  return {
    launch: { scratchDisk: { path: params.fork.sourceDiskPath, sizeFrom: paths.disk } },
    resume: { diskPath: paths.disk },
  };
}
