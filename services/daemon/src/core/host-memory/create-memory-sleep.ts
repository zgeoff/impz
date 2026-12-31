import { match } from 'ts-pattern';
import { buildRefused } from '../tables/refused';
import type { TrySleep } from '../turns/create-try-sleep';
import type { MemoryDeps } from './ram-governor';

// The existing sleep path keeps the full disk error for the caller. Admission needs
// only whether a victim slept and whether more disk space would have helped.
export function createMemorySleep(trySleep: TrySleep): MemoryDeps['trySleep'] {
  return async (id, reason) => {
    const outcome = await trySleep(id, reason, { by: 'governor' });

    return match(outcome)
      .with('slept', () => null)
      .with('diskFull', () => buildRefused('DISK_FULL', 'The disk has no room for the snapshot.'))
      .with('skipped', 'failed', { kind: 'refused' }, () =>
        buildRefused('CANNOT_SLEEP', 'This imp could not sleep.'),
      )
      .exhaustive();
  };
}
