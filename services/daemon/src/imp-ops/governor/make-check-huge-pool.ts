import type { HugePageReaders } from '../../vm/host/host-resources';
import type { AdmissionRequest } from '../../vm/imps-contract/ram-admission';
import { buildHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { PriorityRam } from '../../vm/vm-config';
import { buildHugePoolAdmission } from './build-huge-pool-admission';

interface PoolGuest {
  readonly id: string;
  readonly handle: VmHandle;
  readonly hugePagesMib: number;
}

interface PoolRefusal {
  readonly impId: string;
  readonly name: string;
  readonly usedMib: number;
  readonly reserveMib: number;
  readonly neededMib: number;
}

interface CheckHugePoolDeps {
  readonly listAwake: () => Promise<readonly PoolGuest[]>;
  readonly hugePages: HugePageReaders | null;

  // admitted guests on 2 MiB pages that are not awake yet, by imp
  readonly pendingHugePages: Map<string, number>;
  readonly onRefused: (refusal: PoolRefusal) => void;
}

export function makeCheckHugePool(
  deps: CheckHugePoolDeps,
): (request: AdmissionRequest, hugePagesMib: number, kept: PriorityRam | null) => Promise<void> {
  const pendingHugePages = deps.pendingHugePages;

  return async (request, hugePagesMib, kept) => {
    const listed = await deps.listAwake();

    const awake = listed.filter((imp) => imp.id !== request.id);

    // A VM that resumes holds some of its pages already, which the free count leaves out.
    const ownHandle = listed.find((imp) => imp.id === request.id)?.handle ?? request.handle;

    const readOwnMib = async (): Promise<number> => {
      if (ownHandle === undefined) {
        return 0;
      }

      const heldMib = await deps.hugePages?.readHugetlbMib(ownHandle);

      return heldMib ?? 0;
    };

    const ownHeldMib = await readOwnMib();

    const requestedMib = Math.max(0, hugePagesMib - ownHeldMib);

    for (const imp of awake) {
      pendingHugePages.delete(imp.id);
    }

    const onPages = awake.filter((imp) => imp.hugePagesMib > 0);

    const held = await Promise.all(
      onPages.map((imp) => deps.hugePages?.readHugetlbMib(imp.handle) ?? Promise.resolve(0)),
    );

    // Guests fault pages in while the reads above run. Read after them, a fault
    // shows in the pool and the guest's count alike, or only in the pool: never
    // as free pool that the guest's count also leaves out.
    const pool = deps.hugePages?.readPool() ?? null;

    const poolAdmission = buildHugePoolAdmission({
      pool,
      awake: onPages.map((imp, index) => ({
        hugePagesMib: imp.hugePagesMib,
        heldMib: held[index] ?? 0,
      })),
      pendingMib: [...pendingHugePages].filter(([id]) => id !== request.id).map(([, mib]) => mib),
      requestedMib,
      keptMib: kept?.mib ?? 0,
    });

    if (poolAdmission.admitted) {
      return;
    }

    if (request.name !== null) {
      deps.onRefused({
        impId: request.id,
        name: request.name,
        usedMib: poolAdmission.committedMib,
        reserveMib: requestedMib,
        neededMib: poolAdmission.neededMib,
      });
    }

    throw buildHugePoolError({
      totalMib: poolAdmission.totalMib,
      committedMib: poolAdmission.committedMib,
      requestedMib,
      ...(kept !== null && { kept }),
    });
  };
}
