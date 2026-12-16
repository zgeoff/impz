import type { ScratchFile } from '../backends/firecracker/create-jails';
import type { ResumeOptions } from '../backends/firecracker/types';
import type { ImpVmPaths } from '../storage/vm-paths';
import type { WakeParams } from './wake-params';

interface ForkWakePlan {
  // for the launch: the empty file that the jail holds at the path of the source's disk, sized like
  // the imp's own
  readonly launch: { readonly scratchDisk?: ScratchFile };

  // for the load: the imp's own socket, in place of the source's that the memory names
  readonly load: { readonly vsockPath?: string };

  // for the resume: the drive goes to the imp's own disk before the guest runs
  readonly resume: ResumeOptions | undefined;
}

// What a wake of a memory fork does about the source's disk and socket that its memory names. A
// wake of any other memory does none of it.
export function pickForkWakePlan(
  params: Pick<WakeParams, 'fork'>,
  paths: Pick<ImpVmPaths, 'disk' | 'vsockSocket'>,
): ForkWakePlan {
  if (params.fork === null) {
    return { launch: {}, load: {}, resume: undefined };
  }

  return {
    launch: { scratchDisk: { path: params.fork.sourceDiskPath, sizeFrom: paths.disk } },
    load: { vsockPath: paths.vsockSocket },
    resume: { diskPath: paths.disk },
  };
}
