import type { GrantNotCopied } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import type { SecretRef } from '../api/types';
import { ImpClaimError } from '../core/claims/imp-claim-error';
import type { openTableCore } from '../core/tables/open-table-core';
import { isRefused } from '../core/tables/refused';
import type { Refused } from '../core/tables/refused';
import type { ImpID, Trx } from '../core/tables/types';
import type { WritableImp } from '../core/write-imp/imp';
import type { ImpWriter } from '../core/write-imp/imp-writer';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ClaimToken } from '../platform/db/types';
import { withImpSavepoint } from '../platform/db/with-imp-transaction';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type {
  CopiedGrants,
  ForkGrantsReport,
  Grants,
} from '../services/secrets-and-grants/grants/types';

type GrantCopyCore = Pick<Awaited<ReturnType<typeof openTableCore>>, 'transact'> & {
  readonly imps: Pick<ImpWriter, 'writeImp'>;
};

const SKIP_CAUSES: Readonly<Record<GrantNotCopied['reason'], string>> = {
  'not-grantable': 'the caller may not grant it',
  clash: 'it has another credential for that host',
  'no-secret': 'the secret is gone',
};

const COPY_FAILED =
  "the source's grants could not be copied, so the fork has none; impd's log has the cause";

// Runs the grants service's part of each copy inside the transaction that its caller has open.
export function createGrantCopies(core: GrantCopyCore, grants: Grants) {
  const joinWrite = <T>(connection: ImpTransaction, work: (trx: Trx) => Promise<T | Refused>) =>
    withImpSavepoint(connection, async (joined) => {
      const answer = await core.transact(work, joined);

      return requireAnswer(answer);
    });

  const withWritable = async <T>(
    trx: Trx,
    impID: string,
    token: ClaimToken | undefined,
    work: (imp: WritableImp) => Promise<T>,
  ): Promise<T | Refused> => {
    const imp = await core.imps.writeImp(
      trx,
      { id: toTagged<ImpID>(impID), by: 'impd', ...(token !== undefined && { token }) },
      {},
    );

    return isRefused(imp) ? imp : work(imp);
  };

  return {
    readCopied: grants.readCopied,

    // A fork whose grants can't be copied is still made, with none of them.
    copyForkGrants: async (
      connection: ImpTransaction,
      source: Readonly<ImpRecord>,
      fork: Readonly<ImpRecord>,
      mayGrant: (secret: SecretRef) => boolean,
    ): Promise<ForkGrantsReport> => {
      const log = getImpdLogger('imps').with({ imp: fork.name });

      try {
        const notCopied = await joinWrite(connection, (trx) =>
          withWritable(trx, fork.id, undefined, (imp) =>
            grants.copyGrants(trx, toTagged<ImpID>(source.id), imp, mayGrant),
          ),
        );

        for (const skipped of notCopied) {
          log.info('forked without grant {secret} of {name}: {cause}', {
            secret: skipped.secret,
            name: source.name,
            cause: SKIP_CAUSES[skipped.reason],
          });
        }

        return { notCopied, error: null };
      } catch (error) {
        log.warning('forked without the grants of {name}: {error}', {
          name: source.name,
          error: getErrorMessage(error),
        });

        return { notCopied: [], error: COPY_FAILED };
      }
    },

    // answers what this host refuses
    writeRestored: (connection: ImpTransaction, impID: string, copied: Readonly<CopiedGrants>) =>
      joinWrite(connection, (trx) =>
        withWritable(trx, impID, undefined, (imp) => grants.writeCopied(trx, imp, copied)),
      ),

    // for an imp that a move has staged here, whose claim has the token
    writeReceived: async (impID: string, copied: Readonly<CopiedGrants>, token: ClaimToken) => {
      const answer = await core.transact((trx) =>
        withWritable(trx, impID, token, (imp) => grants.writeCopied(trx, imp, copied)),
      );

      const skipped = requireAnswer(answer);

      await grants.applyGrants();

      return skipped;
    },

    // answers the names of the secrets it took
    dropReceived: async (impID: string, token: ClaimToken): Promise<readonly string[]> => {
      const answer = await core.transact((trx) =>
        withWritable(trx, impID, token, (imp) => grants.dropGrants(trx, [imp.id], null)),
      );

      const dropped = requireAnswer(answer);

      await grants.applyGrants();

      return dropped.map((grant) => grant.secret);
    },

    probeOffer: (connection: ImpTransaction, impID: string, offered: Readonly<CopiedGrants>) =>
      joinWrite(connection, (trx) => grants.probeCopied(trx, toTagged<ImpID>(impID), offered)),
  };
}

function requireAnswer<T>(answer: T | Refused): T {
  if (isRefused(answer)) {
    throw new ImpClaimError(answer);
  }

  return answer;
}
