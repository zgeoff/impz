import type { Refused } from '../../tables/refused';
import type { HeldRecord } from '../../turns/types';
import type { SleepRequest, YoungGuestWait } from '../sleep/types';
import type { StopOwner, StoredStops } from './create-stored-stops';
import type { OptionalSleepHow } from './types';

interface Transitions {
  readonly sleepImp: (
    imp: HeldRecord,
    reason: string,
    request: SleepRequest,
    youngGuest?: YoungGuestWait,
  ) => Promise<HeldRecord>;
}

interface ForcedBy {
  readonly how: 'forced';
  readonly caller: StopOwner['caller'];
}

export interface StopOperations {
  readonly stopImpVm: (
    imp: HeldRecord,
    how: 'asked' | 'forced',
    owner?: StopOwner,
  ) => Promise<HeldRecord | Refused>;

  readonly sleepImpVm: (
    imp: HeldRecord,
    how: OptionalSleepHow | ForcedBy,
    reason: string,
    youngGuest?: YoungGuestWait,
  ) => Promise<HeldRecord | Refused>;
}

export function buildStopOperations(transitions: Transitions, stored: StoredStops): StopOperations {
  return {
    stopImpVm: stored.stop,
    sleepImpVm: (imp, how, reason, youngGuest) => {
      const mode = typeof how === 'object' ? how.how : how;
      const caller = typeof how === 'object' ? how.caller : undefined;

      return stored.sleep(
        imp,
        mode,
        (request) => transitions.sleepImp(imp, reason, request, youngGuest),
        caller,
      );
    },
  };
}
