import type { HostCheck } from '../../core/write-imp/ask';
import { buildCredentialGoneRefusal } from '../../services/access/build-credential-gone-refusal';
import type { AccessTables } from '../../services/access/storage/types';

// Refuses a caller whose token's row is gone, as the check of a real call does in its transaction.
export function makeTokenCheck(storage: AccessTables, tokenId: string): HostCheck {
  return async (trx) => {
    const rows = await storage.tables.select(trx).from('tokens').where('id', '=', tokenId).list();

    return rows.length === 0 ? buildCredentialGoneRefusal() : null;
  };
}
