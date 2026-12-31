import type { Refused } from '../../tables/refused';
import type { HeldRecord } from '../../turns/types';
import type { SleepRequest, StopOwner, StoredStops } from './create-stored-stops';
import type { OptionalSleepHow } from './types';

interface Transitions<Wait> {
  readonly sleepImpVm: (
    imp: HeldRecord,
    reason: string,
    request: SleepRequest,
    youngGuest?: Wait,
  ) => Promise<HeldRecord>;
}

interface ForcedBy {
  readonly how: 'forced';
  readonly caller: StopOwner['caller'];
}

export interface StopOperations<Wait> {
  readonly stopImpVm: (
    imp: HeldRecord,
    how: 'asked' | 'forced',
    owner?: StopOwner,
  ) => Promise<HeldRecord>;

  readonly sleepImpVm: (
    imp: HeldRecord,
    how: OptionalSleepHow | ForcedBy,
    reason: string,
    youngGuest?: Wait,
  ) => Promise<HeldRecord | Refused>;
}

export function buildStopOperations<Wait>(
  transitions: Transitions<Wait>,
  stored: StoredStops,
): StopOperations<Wait> {
  return {
    stopImpVm: stored.stop,
    sleepImpVm: (imp, how, reason, youngGuest) => {
      const mode = typeof how === 'object' ? how.how : how;
      const caller = typeof how === 'object' ? how.caller : undefined;

      return stored.sleep(
        imp,
        mode,
        (request) => transitions.sleepImpVm(imp, reason, request, youngGuest),
        caller,
      );
    },
  };
}
