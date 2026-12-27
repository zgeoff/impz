import { AsyncLocalStorage } from 'node:async_hooks';
import invariant from 'tiny-invariant';

interface TransactionScope {
  readonly token: object;
  isOpen: boolean;
}

const scope = new AsyncLocalStorage<TransactionScope>();

export function requireOutsideTransaction(): void {
  invariant(
    scope.getStore()?.isOpen !== true,
    'A turn or another transaction would wait for this transaction. Pass its trx to a read.',
  );
}

export function requireActiveTransaction(token: object): void {
  const active = scope.getStore();

  invariant(
    active?.isOpen === true && active.token === token,
    'The transaction is outside its active callback.',
  );
}

export async function runInTransaction<T>(token: object, work: () => Promise<T>): Promise<T> {
  const current = { token, isOpen: true };

  try {
    return await scope.run(current, work);
  } finally {
    current.isOpen = false;
  }
}
