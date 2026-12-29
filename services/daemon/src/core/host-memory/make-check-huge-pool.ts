import type { HugePageReaders } from '../../vm/host/host-resources';
import type { AdmissionRequest } from '../../vm/imps-contract/ram-admission';
import { buildHugePoolError } from '../../vm/imps-contract/ram-budget-error';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import type { PriorityRam } from '../../vm/vm-config';
import { buildHugePoolAdmission } from './build-huge-pool-admission';
import type { HugePoolAdmission } from './build-huge-pool-admission';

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

  // the pause before the pool is read again, for a refusal whose reading moved
  readonly wait: (delayMs: number) => Promise<void>;
}

interface HugePoolReading {
  readonly kept: PriorityRam | null;
  readonly ownHeldMib: number;
  readonly poolAdmission: HugePoolAdmission;

  // whether a guest's count changed between the two reads around the pool
  readonly hasMoved: boolean;
}

// A guest that wakes faults its pages in for a moment, so a refusal on a reading that moved is read
// again, for about a second, before it stands.
const SETTLE_ROUNDS = 20;
const SETTLE_WAIT_MS = 50;

export function makeCheckHugePool(
  deps: CheckHugePoolDeps,
): (
  request: Omit<AdmissionRequest, 'vmId'>,
  hugePagesMib: number,
  readKept: () => Promise<PriorityRam | null>,
) => Promise<void> {
  const pendingHugePages = deps.pendingHugePages;

  const readGuests = async (
    request: Omit<AdmissionRequest, 'vmId'>,
    readKept: () => Promise<PriorityRam | null>,
  ) => {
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

    return { kept, onPages, counted, readHeld };
  };

  return async (request, hugePagesMib, readKept) => {
    // Guests fault pages in and give them back while these reads run, so the pool is read between
    // two reads of each guest's count, and the lower one holds: a page that moved shows as taken
    // or as not yet held, never as free pool that the guest's count also leaves out.
    const readAdmission = async (): Promise<HugePoolReading> => {
      const guests = await readGuests(request, readKept);
      const heldBefore = await guests.readHeld();

      const pool = deps.hugePages?.readPool() ?? null;

      const heldAfter = await guests.readHeld();

      const [ownHeldMib = 0, ...held] = heldBefore.map((mib, index) =>
        Math.min(mib, heldAfter[index] ?? 0),
      );

      return {
        kept: guests.kept,
        ownHeldMib,
        hasMoved: heldBefore.some((mib, index) => mib !== heldAfter[index]),
        poolAdmission: buildHugePoolAdmission({
          pool,
          awake: guests.onPages.map((imp, index) => ({
            hugePagesMib: imp.hugePagesMib,
            heldMib: held[index] ?? 0,
          })),
          pendingMib: [...pendingHugePages]
            .filter(([id]) => !guests.counted.has(id))
            .map(([, mib]) => mib),
          requested: { hugePagesMib, heldMib: ownHeldMib },
          keptMib: guests.kept?.mib ?? 0,
        }),
      };
    };

    let reading = await readAdmission();

    // A page that moved counts as taken and as not yet held, which may refuse a guest that fits,
    // so such a refusal reads again; a reading in which no count moved counts each page once.
    for (
      let round = 1;
      !reading.poolAdmission.admitted &&
      hugePagesMib <= reading.poolAdmission.totalMib &&
      reading.hasMoved &&
      round < SETTLE_ROUNDS;
      round += 1
    ) {
      await deps.wait(SETTLE_WAIT_MS);

      reading = await readAdmission();
    }

    const poolAdmission = reading.poolAdmission;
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
      ...(reading.kept !== null && { kept: reading.kept }),
    });
  };
}
