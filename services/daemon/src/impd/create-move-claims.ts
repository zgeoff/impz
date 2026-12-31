import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { ImpClaimError } from '../core/claims/imp-claim-error';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import type { HeldRecord } from '../core/turns/types';
import type { Claim } from '../core/write-imp/claim';
import type { ImpWriter } from '../core/write-imp/imp-writer';
import type { MoveClaims } from '../features/moves/move-claims';
import type { ImpRecord } from '../platform/db/list-imps';
import { readImpById } from '../platform/db/list-imps';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { MOVING_RETRY_AFTER_S } from '../platform/errors/build-not-found-error';
import { buildPublicError } from '../platform/errors/build-public-error';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';

type MoveCore = Pick<
  Awaited<ReturnType<typeof openTableCore>>,
  'openClaims' | 'transact' | 'readLegacyQueries'
> & {
  readonly imps: ImpWriter;

  // no while the imp has something that can't leave this host with it
  readonly mayMove: (id: ImpID, trx: Trx) => Promise<boolean>;
};

export function createMoveClaims(core: MoveCore): MoveClaims {
  const claims = core.openClaims({
    feature: 'moves',

    // The move service settles each claim at a start, from the ticket or the start that its key
    // names, so the claim stays as it is here.
    recover: () => Promise.resolve(),
  });

  const buildClaim = (key: string, imp: Readonly<Pick<ImpRecord, 'name' | 'project'>>): Claim => {
    const handed = key.startsWith('gone/');
    const arriving = key.startsWith('arriving/');
    const name = formatImpRef(imp);

    const refusal = arriving
      ? buildRefused('ARRIVING', `${name} is arriving from another host`, { name })
      : buildRefused(
          'MOVING',
          `${name} is moving between hosts; try again in ${MOVING_RETRY_AFTER_S} s`,
          { retryAfterS: MOVING_RETRY_AFTER_S },
        );

    return {
      token: claims.buildToken(key),
      ownerMay: handed ? 'remove' : 'keep',
      isHidden: handed || arriving,
      refusal: handed
        ? buildRefused('MOVED', 'Another host owns this imp. Use the destination host.', { name })
        : refusal,
    };
  };

  return {
    buildClaim,
    buildToken: claims.buildToken,
    claimSource: (connection: ImpTransaction, held: HeldRecord, key: string, target: ImpTarget) =>
      withImpSavepoint(connection, async (joined) => {
        const answer = await core.transact(
          (trx, atMs) =>
            core.imps.claimImp(
              trx,
              held,
              async () => {
                const db = core.readLegacyQueries(trx);

                const current = await readImpById(db, held.id);

                if (
                  current !== undefined &&
                  !(await core.mayMove(toTagged<ImpID>(current.id), trx))
                ) {
                  throw buildPublicError(formatImpRef(current));
                }

                if (current !== undefined && target.caller !== undefined) {
                  const caller = await requireLiveCredential(db, target.caller, atMs);

                  target.checkHeld?.(caller, current);
                }

                return null;
              },
              buildClaim(key, held),
            ),
          joined,
        );

        if (isRefused(answer)) {
          throw new ImpClaimError(answer);
        }
      }),
    writeClaim: (
      connection: ImpTransaction,
      imp: ImpRecord,
      key: string,
      replacement: string | null,
    ) =>
      withImpSavepoint(connection, async (joined) => {
        const answer = await core.transact(
          (trx) =>
            core.imps.writeImp(
              trx,
              {
                id: toTagged<ImpID>(imp.id),
                by: 'impd',
                token: claims.buildToken(key),
              },
              { claim: replacement === null ? null : buildClaim(replacement, imp) },
            ),
          joined,
        );

        if (isRefused(answer)) {
          throw new ImpClaimError(answer);
        }
      }),
  };
}
