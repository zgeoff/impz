import invariant from 'tiny-invariant';
import type { Fallback } from '../../vm/imps-contract/types';
import type { RunningVm } from '../../vm/runtime/vm-runtime';

type FreshBoot = (fallback: Fallback) => Promise<RunningVm>;

export interface FreshBoots {
  // the boot that the VM runtime calls when a wake gives up on its memory, which finds the wake of
  // the imp that is in flight
  readonly boot: (impId: string, fallback: Fallback) => Promise<RunningVm>;

  // names the boot of the imp's wake until the returned function is called
  readonly register: (impId: string, boot: FreshBoot) => () => void;
}

// The VM runtime is built before the imp service, and its fresh boot needs the locked imp of a
// wake, so the composition root passes this runtime's `boot` and each wake registers its own.
export function buildFreshBoots(): FreshBoots {
  const registered = new Map<string, FreshBoot>();

  return {
    boot: (impId, fallback) => {
      const boot = registered.get(impId);

      invariant(boot, `a fresh boot of imp ${impId} ran outside its wake`);

      return boot(fallback);
    },
    register: (impId, boot) => {
      registered.set(impId, boot);

      return () => {
        registered.delete(impId);
      };
    },
  };
}
