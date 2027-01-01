import { ignoreRejection } from '@zgeoff/std';
import type { LoggedDatabase } from '../../core/events/open-imp-database';
import type { buildOperationKiller } from './build-operation-killer';

type OperationKiller = ReturnType<typeof buildOperationKiller>;

// Hands the first killer that has not stopped its impd to each impd that starts, so a test can
// kill an impd again after a restart. An impd past the last killer gets the plain database.
export function buildKillerChain(killers: readonly OperationKiller[]) {
  const state = { index: 0 };

  killers.forEach((killer, position) => {
    const follow = async (): Promise<void> => {
      await killer.stopped;

      state.index = Math.max(state.index, position + 1);
    };

    ignoreRejection(follow(), 'the death of a killer only ever resolves');
  });

  return {
    wrap: (db: LoggedDatabase): LoggedDatabase => killers[state.index]?.wrap(db) ?? db,
  };
}
