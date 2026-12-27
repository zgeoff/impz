import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../platform/db/list-imps';
import { HOLD, recordTurns } from './constants';
import { isHeldRecord } from './is-held-record';
import { toHeldRecord } from './to-held-record';
import type { HeldRecord } from './types';

export async function commitHeldRecord(
  held: HeldRecord,
  write: (finish: (next: ImpRecord) => HeldRecord) => Promise<HeldRecord>,
): Promise<HeldRecord> {
  const turn = recordTurns.get(held[HOLD]);

  invariant(
    turn !== undefined && isHeldRecord(held),
    `imp ${held.id}: a state write needs the imp's lock`,
  );

  const commit = Promise.withResolvers<void>();

  try {
    return await write((next) => {
      const result = toHeldRecord(held, next);

      // Kysely commits asynchronously after the transaction callback returns.
      turn.commits.add(commit.promise);

      return result;
    });
  } finally {
    turn.commits.delete(commit.promise);
    commit.resolve();
  }
}
