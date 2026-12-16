import invariant from 'tiny-invariant';
import type { ScratchFile } from '../backends/firecracker/create-jails';
import type { LoadPlan } from '../backends/firecracker/types';
import type { ImpVmPaths } from '../storage/vm-paths';
import { pickForkWakePlan } from './pick-fork-wake-plan';
import type { WakeParams } from './wake-params';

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

// What a restore's launch and load ask for. A memory fork's names the source's disk and socket. A
// boot template's reaches the jail only as read-only files, names the template's own tap and
// socket, and tracks no dirty pages; it restores only in a namespace.
export function pickRestorePlan(
  params: Pick<WakeParams, 'fork' | 'template' | 'hugePages' | 'isVsockOverridden'>,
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
      ...(params.isVsockOverridden && { vsockPath: paths.vsockSocket }),
      ...fork.load,
      ...(params.hugePages !== null && { hugePages: params.hugePages }),
    },
  };
}
