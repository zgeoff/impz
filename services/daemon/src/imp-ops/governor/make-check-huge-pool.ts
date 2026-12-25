import type { HugePageReaders } from '../../vm/host/host-resources';
import type { AdmissionRequest } from '../../vm/imps-contract/ram-admission';
import { buildHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { PriorityRam } from '../../vm/vm-config';
import { buildHugePoolAdmission } from './build-huge-pool-admission';
import type { HugePoolAdmission } from './build-huge-pool-admission';

// the readings of the pool that one admission takes while the guests' counts move
const MAX_POOL_READS = 5;

interface PoolGuest {
  readonly id: string;
  readonly handle: VmHandle;
  readonly hugePagesMib: number;
}

// a guest that is not awake, and whose VM outlived its stop
export interface PoolSurvivor {
  readonly id: string;
  readonly handle: VmHandle | undefined;
  readonly hugePagesMib: number;
}

interface HugePoolReading {
  readonly admission: HugePoolAdmission;
  readonly ownHeldMib: number;

  // whether a guest's count of its pages differed between the reads around the pool's
  readonly hasMoved: boolean;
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

  readonly survivors: ReadonlyMap<string, PoolSurvivor>;
  readonly onRefused: (refusal: PoolRefusal) => void;
}

export function makeCheckHugePool(
  deps: CheckHugePoolDeps,
): (
  request: AdmissionRequest,
  hugePagesMib: number,
  readKept: () => Promise<PriorityRam | null>,
) => Promise<void> {
  const pendingHugePages = deps.pendingHugePages;

  return async (request, hugePagesMib, readKept) => {
    const listed = await deps.listAwake();

    // Read after the charges: a priority imp that shrinks or sleeps between the two reads then
    // counts in both, where the other order would give its freed pages to anyone.
    const kept = await readKept();

    const awake = listed.filter((imp) => imp.id !== request.id);

    // A VM that resumes holds some of its pages already, which the free count leaves out.
    const ownHandle = listed.find((imp) => imp.id === request.id)?.handle ?? request.handle;

    // A guest listed with no charge may be one whose page type could not be recorded, so what
    // admission charged it stays until its VM exits.
    const awakeOnPages = awake
      .map((imp) => ({
        id: imp.id,
        handle: imp.handle,
        hugePagesMib: imp.hugePagesMib > 0 ? imp.hugePagesMib : (pendingHugePages.get(imp.id) ?? 0),
      }))
      .filter((imp) => imp.hugePagesMib > 0);

    for (const imp of awake.filter((listedImp) => listedImp.hugePagesMib > 0)) {
      pendingHugePages.delete(imp.id);
    }

    const survivors = [...deps.survivors.values()].filter(
      (survivor) => !listed.some((imp) => imp.id === survivor.id) && survivor.id !== request.id,
    );

    const onPages = [...awakeOnPages, ...survivors];

    const counted = new Set([request.id, ...onPages.map((imp) => imp.id)]);

    const handles = [ownHandle, ...onPages.map((imp) => imp.handle)];

    const readHeld = (): Promise<number[]> =>
      Promise.all(
        handles.map(async (handle) => {
          const heldMib =
            handle === undefined ? undefined : await deps.hugePages?.readHugetlbMib(handle);

          return heldMib ?? 0;
        }),
      );

    // Guests fault pages in and give them back while these reads run, so the pool is read between
    // two reads of each guest's count, and the lower one holds: a page that moved shows as taken
    // or as not yet held, never as free pool that the guest's count also leaves out.
    const readAdmission = async (): Promise<HugePoolReading> => {
      const heldBefore = await readHeld();

      const pool = deps.hugePages?.readPool() ?? null;

      const heldAfter = await readHeld();

      const [ownHeldMib = 0, ...held] = heldBefore.map((mib, index) =>
        Math.min(mib, heldAfter[index] ?? 0),
      );

      const admission = buildHugePoolAdmission({
        pool,
        awake: onPages.map((imp, index) => ({
          hugePagesMib: imp.hugePagesMib,
          heldMib: held[index] ?? 0,
        })),
        pendingMib: [...pendingHugePages].filter(([id]) => !counted.has(id)).map(([, mib]) => mib),
        requested: { hugePagesMib, heldMib: ownHeldMib },
        keptMib: kept?.mib ?? 0,
      });

      return {
        admission,
        ownHeldMib,
        hasMoved: heldBefore.some((mib, index) => mib !== heldAfter[index]),
      };
    };

    // A page that moved counts twice, which refuses a guest that fits a pool spent to the page,
    // such as beside a guest that faults its pages in as it wakes, so the pool is read again while
    // the counts move and the guests' whole memory fits it.
    const readSettledAdmission = async (readsLeft: number): Promise<HugePoolReading> => {
      const admissionReading = await readAdmission();

      const admission = admissionReading.admission;

      if (
        readsLeft <= 1 ||
        admission.admitted ||
        !admission.fitsWholePool ||
        !admissionReading.hasMoved
      ) {
        return admissionReading;
      }

      return readSettledAdmission(readsLeft - 1);
    };

    const reading = await readSettledAdmission(MAX_POOL_READS);

    const poolAdmission = reading.admission;
    const requestedMib = Math.max(0, hugePagesMib - reading.ownHeldMib);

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
