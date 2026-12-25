import type { HugePagePool } from '../../vm/host/host-resources';

interface HugePageGuest {
  readonly hugePagesMib: number;
  readonly heldMib: number;
}

export interface HugePoolInput {
  readonly pool: HugePagePool | null;
  readonly awake: readonly HugePageGuest[];
  readonly pendingMib: readonly number[];

  // the new guest, whose VM holds some of its pages already when it resumes
  readonly requested: HugePageGuest;

  // the priority imps' RAM that they leave unused, which the new guest may not take
  readonly keptMib: number;
}

export type HugePoolAdmission =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      readonly totalMib: number;
      readonly committedMib: number;
      readonly neededMib: number;

      // whether every guest's whole memory fits the whole pool, so that only the free count refused
      readonly fitsWholePool: boolean;
    };

// The free pool must hold every block the guests have yet to take. A guest that gives pages back and
// takes others while impd reads makes the free pool look too large, so every guest's whole memory
// must fit the whole pool too.
export function buildHugePoolAdmission(input: HugePoolInput): HugePoolAdmission {
  const growthMib = input.awake.reduce((sum, guest) => sum + getUntakenMib(guest), 0);
  const chargedMib = input.awake.reduce((sum, guest) => sum + guest.hugePagesMib, 0);
  const pendingMib = input.pendingMib.reduce((sum, mib) => sum + mib, 0);
  const totalMib = input.pool?.totalMib ?? 0;
  const freeMib = input.pool?.freeMib ?? 0;
  const promisedMib = growthMib + pendingMib;

  const wholePoolNeededMib =
    chargedMib + pendingMib + input.keptMib + input.requested.hugePagesMib - totalMib;

  const neededMib = Math.max(
    promisedMib + input.keptMib + getUntakenMib(input.requested) - freeMib,
    wholePoolNeededMib,
  );

  if (neededMib <= 0) {
    return { admitted: true };
  }

  return {
    admitted: false,
    totalMib,
    committedMib: Math.max(totalMib - freeMib + promisedMib, chargedMib + pendingMib),
    neededMib,
    fitsWholePool: wholePoolNeededMib <= 0,
  };
}

function getUntakenMib(guest: Readonly<HugePageGuest>): number {
  return Math.max(0, guest.hugePagesMib - guest.heldMib);
}
