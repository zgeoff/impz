import { match } from 'ts-pattern';
import { buildRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { IdleSleepRuntime } from './types';

interface SleepAttempt {
  readonly id: string;
  readonly lastUseMs: number;
  readonly why: string;
}

export function buildIdleSleepDrivers(runtime: IdleSleepRuntime) {
  return {
    trySleep: async (attempt: SleepAttempt): Promise<Refused | null> => {
      const outcome = await runtime.trySleepImp(attempt.id, attempt.why, {
        by: 'idle',
        seenActiveAt: attempt.lastUseMs,
      });

      return match(outcome)
        .with('slept', () => null)
        .with('skipped', () => buildRefused('BUSY', 'It was in use when it was due to sleep.'))
        .with('diskFull', () =>
          buildRefused('DISK_FULL', 'The disk has no room to save its memory. Free disk space.'),
        )
        .with('failed', () =>
          buildRefused('SLEEP_FAILED', 'The last try to put it to sleep failed. See impd’s log.'),
        )
        .with({ kind: 'refused' }, (refusal) => refusal)
        .exhaustive();
    },
    readParked: (id: string): Refused | null => {
      const parked = runtime.readParked(id);

      return parked === undefined
        ? null
        : buildRefused(
            'PARKED',
            `Operation ${parked.id} is parked: ${parked.why}. Only remove works on this imp.`,
          );
    },
  };
}
