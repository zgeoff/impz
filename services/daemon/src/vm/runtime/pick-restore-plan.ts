import invariant from 'tiny-invariant';
import type { WakePlan } from '../../core/drivers/vm/types';
import type { ScratchFile } from '../backends/firecracker/create-jails';
import type { LoadPlan } from '../backends/firecracker/types';
import type { ImpVmPaths } from '../storage/vm-paths';
import { pickForkWakePlan } from './pick-fork-wake-plan';

interface RestorePlan {
  // what the launch adds to the files that the jail binds
  readonly launch: {
    readonly purpose: 'wake' | 'restore';
    readonly memory?: { readonly vmstate: string; readonly memFile: string };
    readonly scratchDisk?: ScratchFile;
    readonly template?: { readonly placeholderPath: string; readonly memFile: string };
  };

  // what the load adds to the memory's files
  readonly load: Pick<LoadPlan, 'tap' | 'vsockPath' | 'hasDirtyTracking' | 'hugePages'>;
}

// Each load names the imp's own socket, because the memory of a fork, of a boot template and of an
// imp that a move brought names another one.
export function pickRestorePlan(
  params: Pick<WakePlan, 'fork' | 'template' | 'hugePages'>,
  memory: Readonly<{ vmstate: string; memFile: string }>,
  paths: Pick<ImpVmPaths, 'disk' | 'vsockSocket'>,
  nic: Readonly<{ tap: string; netns: string | null }>,
): RestorePlan {
  if (params.template !== null) {
    invariant(nic.netns !== null, 'a boot template restores only in a namespace');

    return {
      launch: {
        purpose: 'restore',
        template: { placeholderPath: params.template.placeholderPath, memFile: memory.memFile },
      },
      load: {
        tap: nic.tap,
        vsockPath: paths.vsockSocket,
        hasDirtyTracking: false,
        ...(params.hugePages === '2M' && { hugePages: '2M' as const }),
      },
    };
  }

  const fork = pickForkWakePlan(params, paths);

  return {
    launch: { purpose: 'wake', memory, ...fork.launch },
    load: {
      ...(nic.netns === null ? {} : { tap: nic.tap }),
      vsockPath: paths.vsockSocket,
      ...(params.hugePages !== null && { hugePages: params.hugePages }),
    },
  };
}
