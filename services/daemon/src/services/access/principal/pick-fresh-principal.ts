import { toLegacyGrants } from '../../../platform/caller/to-legacy-grants';
import type { Principal } from '../../../platform/caller/types';
import type { TokenRecord } from '../storage/list-token-records';

type Row = Pick<TokenRecord, 'grants' | 'scope' | 'imps' | 'grantable' | 'imageRefPrefix'>;

// Pure: the principal as its token's row holds it now. A principal that no token's row backs, such
// as a tailnet caller or an OAuth grant, is the same principal.
export function pickFreshPrincipal(
  principal: Readonly<Principal>,
  row: Readonly<Row> | undefined,
): Principal {
  return row === undefined
    ? principal
    : {
        ...principal,
        grants: row.grants ?? toLegacyGrants(row),
        grantable: row.grantable,
        imageRefPrefix: row.imageRefPrefix,
      };
}
