import { toSettledResult } from '@zgeoff/std';
import type { Refused } from '../tables/refused';

// Runs work that has a transaction open, which only a throw rolls back. Work that refuses ends the
// transaction, and answers with the refusal.
export async function withRefusalRollback<T, Refusal extends Refused = Refused>(
  work: (refuse: (refused: Refusal) => never) => Promise<T>,
): Promise<T | Refusal> {
  const ended: { refusal: Refusal | null } = { refusal: null };

  const rolledBack = new Error('the transaction ended in a refusal');

  const settled = await toSettledResult(
    work((refused) => {
      ended.refusal = refused;
      throw rolledBack;
    }),
  );

  if (settled.status === 'fulfilled') {
    return settled.value;
  }

  if (settled.reason === rolledBack && ended.refusal !== null) {
    return ended.refusal;
  }

  throw settled.reason;
}
