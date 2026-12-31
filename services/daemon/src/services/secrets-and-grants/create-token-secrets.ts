import { toTagged } from '@zgeoff/std';
import type { ImpID, Trx } from '../../core/tables/types';
import { dropGrants } from './grants/drop-grants';
import { readSecretGeneration } from './storage/read-secret';
import type { SecretTables } from './storage/types';

// What a token's list of grantable secrets needs, in the transaction that writes the token.
export function createTokenSecrets(storage: SecretTables) {
  return {
    readSecretGeneration: (name: string, trx?: Trx) => readSecretGeneration(storage, name, trx),

    // answers how many grants it took
    dropGrants: async (
      trx: Trx,
      impIDs: readonly string[],
      secrets: readonly string[],
    ): Promise<number> => {
      const dropped = await dropGrants(
        storage,
        trx,
        impIDs.map((id) => toTagged<ImpID>(id)),
        secrets,
      );

      return dropped.length;
    },
  };
}
