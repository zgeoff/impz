import { readOperation } from '@impz/durable';
import type { ClaimToken } from '../../core/write-imp/claim';
import { readMoveStartClaimKey } from '../../platform/db/build-move-start-claim-key';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import type { MoveClaims } from './move-claims';
import { MOVE_START_KIND } from './move-start-kind';

type StopOwner =
  | { readonly kind: 'none' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'holds'; readonly token: ClaimToken };

// The start of a move stops its source as a child of its own operation. That stop may run only while
// the start still claims the imp, since an undone start may have left the imp running for its user.
export function makeReadStopOwner(db: ImpDatabase, claims: Pick<MoveClaims, 'buildToken'>) {
  return async (operationId: string, imp: ImpRecord): Promise<StopOwner> => {
    const stop = await readOperation(db, operationId);

    const parentId = stop?.parentId ?? null;
    const parent = parentId === null ? null : await readOperation(db, parentId);

    if (parent?.kind !== MOVE_START_KIND) {
      return { kind: 'none' };
    }

    const move = toMoveClaim(imp.claim);

    return parent.targetId === imp.id &&
      move !== null &&
      readMoveStartClaimKey(move.key)?.operationId === parentId
      ? { kind: 'holds', token: claims.buildToken(move.key) }
      : { kind: 'gone' };
  };
}
