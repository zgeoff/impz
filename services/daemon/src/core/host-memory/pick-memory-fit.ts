import type { ProtectedImp } from '../../vm/imps-contract/ram-budget-error';
import type { StartAdmission } from './build-start-admission';
import { buildUsageTotals } from './build-usage-totals';
import type { MeasuredImp, UsageInput } from './build-usage-totals';
import { collectProtectedImps } from './collect-protected-imps';
import type { EffectiveShortfall } from './pick-effective-shortfall';
import { pickRoomVictims } from './pick-room-victims';
import type { RoomRules } from './pick-room-victims';
import type { AwakeImp } from './types';

export interface HostUsageInput extends UsageInput {
  readonly awake: readonly (AwakeImp & MeasuredImp)[];
}

type MemoryFitPick =
  | { readonly kind: 'now' }
  | { readonly kind: 'after-sleep' }
  | {
      readonly kind: 'short';
      readonly shortfall: EffectiveShortfall;
      readonly protected: readonly ProtectedImp[];
    };

// What a start would meet on one reading of the host: it drops from the reading, one by one, the
// imps that a grant would put to sleep.
export function pickMemoryFit(
  input: HostUsageInput,
  admission: Pick<StartAdmission, 'findShortfall'>,
  rules: RoomRules,
): MemoryFitPick {
  let left = input;

  for (;;) {
    const usage = buildUsageTotals(left);
    const shortfall = admission.findShortfall(usage, 0);

    if (shortfall.missingMib <= 0) {
      return { kind: left === input ? 'now' : 'after-sleep' };
    }

    const picked = pickRoomVictims(left.awake, usage, shortfall, rules);
    const [victim] = picked.victims;

    if (victim === undefined || !picked.enough) {
      return {
        kind: 'short',
        shortfall,
        protected: collectProtectedImps(picked.candidates, null),
      };
    }

    left = dropVM(left, victim.vmID);
  }
}

function dropVM(input: HostUsageInput, vmID: string): HostUsageInput {
  const isLeft = input.awake.map((imp) => imp.vmID !== vmID);

  return {
    ...input,
    awake: input.awake.filter((_, index) => isLeft[index]),
    readings: input.readings.filter((_, index) => isLeft[index]),
    reservations: input.reservations.filter((reservation) => reservation.id !== vmID),
    pendingPool: input.pendingPool.filter((pending) => pending.id !== vmID),
  };
}
