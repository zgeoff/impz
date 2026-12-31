import type { TryResult } from '../../platform/process/keyed-mutex';

// what a part that objected to the sleep answered
interface PartRefusal {
  readonly kind: 'refused';
  readonly code: string;
  readonly message: string;
}

export type SleepOutcome = 'slept' | 'skipped' | 'failed' | 'diskFull' | PartRefusal;

export type SleepPolicy =
  | { readonly by: 'governor' }
  | { readonly by: 'idle'; readonly seenActiveAt: number };

// The governor calls this while it holds admission, which a boot under the
// imp's turn may wait for, so waiting for a turn here would deadlock.
export type TrySleep = (id: string, reason: string, policy: SleepPolicy) => Promise<SleepOutcome>;

export function createTrySleep<T>(
  tryWithImp: (
    id: string,
    action: (held: T) => Promise<SleepOutcome>,
  ) => Promise<TryResult<SleepOutcome>>,
  sleep: (held: T, reason: string, policy: SleepPolicy) => Promise<SleepOutcome>,
): TrySleep {
  return async (id, reason, policy) => {
    const result = await tryWithImp(id, (held) => sleep(held, reason, policy));

    return result.ran ? result.value : 'skipped';
  };
}
