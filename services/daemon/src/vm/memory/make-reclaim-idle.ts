import type { ElasticImp, MemoryControllerDeps } from './memory-controller';
import { shrinkGuest } from './shrink-guest';

const RECLAIM_TIME_LIMIT_MS = 1000;

// what the controller keeps of a guest, which an unplug here moves too
interface ReclaimState {
  lowerTo: number | null;
  uncountedGrow: { totalMib: number } | null;
}

interface ReclaimIdleParts {
  readonly deps: MemoryControllerDeps;
  readonly states: ReadonlyMap<string, ReclaimState>;
  readonly settlePool: (imp: ElasticImp) => Promise<void>;
}

// Unplugs the spare memory of each idle guest, or of each on the pool alone, and answers the MiB
// that came back.
export function makeReclaimIdle(
  parts: ReclaimIdleParts,
): (accept: (imp: ElasticImp) => boolean) => Promise<number> {
  const deps = parts.deps;
  const now = deps.now;

  return async (accept) => {
    const imps = await deps.listElastic();

    const idle = imps.filter((imp) => accept(imp) && !deps.isBusy(imp.id));

    const shrinkIdleImp = async (imp: ElasticImp): Promise<number> => {
      const freed = { mib: 0 };

      await deps.tryWhileRunning(
        imp.id,
        async () => {
          const shrunk = await shrinkGuest(deps.hotplug, imp.handle, {
            timeLimitMs: RECLAIM_TIME_LIMIT_MS,
            ...(deps.sleep !== undefined && { sleep: deps.sleep }),
            now,
            isHeld: (guest) => {
              deps.swapActivity.observe(imp.id, guest, now());

              return deps.swapActivity.isHolding(imp.id, now());
            },
          });

          const afterMib = shrunk.pluggedMib;

          deps.setPluggedMib(imp.id, afterMib);

          const state = parts.states.get(imp.id);

          if (state !== undefined && afterMib < shrunk.reachedMib) {
            state.lowerTo = afterMib;
            state.uncountedGrow = null;
          } else if (
            state !== undefined &&
            state.uncountedGrow !== null &&
            afterMib < shrunk.before.requestedMib
          ) {
            state.uncountedGrow.totalMib -= shrunk.before.requestedMib - afterMib;
          }

          // an unplug that the hold stopped leaves the limit to follow the size the guest holds
          if (
            state !== undefined &&
            state.lowerTo !== null &&
            shrunk.before.requestedMib < shrunk.before.pluggedMib &&
            afterMib >= shrunk.before.pluggedMib
          ) {
            state.lowerTo = afterMib;
          }

          freed.mib = Math.max(0, shrunk.reachedMib - afterMib);

          if (imp.isOnPool === true) {
            await parts.settlePool(imp);
          }
        },
        imp.handle.vmId,
      );

      return freed.mib;
    };

    const freed = await Promise.all(idle.map((imp) => shrinkIdleImp(imp).catch(() => 0)));

    return freed.reduce((sum, mib) => sum + mib, 0);
  };
}
