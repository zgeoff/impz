import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { checkRepoPins, writeRepoPins } from '../../platform/db/check-repo-pins';
import type { RepoPinOutcome } from '../../platform/db/check-repo-pins';
import { createCheckedGrant, removeCheckedGrant } from '../../platform/db/create-checked-grant';
import { createForkGrants } from '../../platform/db/create-fork-grants';
import type {
  ImpRightsCaller,
  ImpRightsTarget,
  ImpRightsWriter,
} from '../../platform/db/imp-rights-writer';
import { readImpById, writeImpExposure } from '../../platform/db/list-imps';
import { readEgressPolicy, writeEgressPolicy } from '../../platform/db/read-egress-policy';
import { removeImpGrants } from '../../platform/db/remove-imp-grants';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import type { ClaimToken, LiveCredential } from '../../platform/db/types';
import type { JoinedTransaction } from '../../platform/db/with-imp-transaction';
import { buildNotFoundError } from '../../platform/errors/build-not-found-error';
import { ImpClaimError } from '../claims/imp-claim-error';
import type { Transaction, Transactions } from '../tables/create-transactions';
import { isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import type { ImpID, Trx } from '../tables/types';
import type { ImpWriter } from './imp-writer';

interface ProofOptions {
  readonly live?: LiveCredential | undefined;
  readonly caller?: ImpRightsCaller | undefined;
  readonly token?: ClaimToken | undefined;
}

export function createImpRightsWriter(
  transactions: Transactions,
  imps: Pick<ImpWriter, 'writeImp'>,
): ImpRightsWriter {
  const withProof = async <T>(
    trx: Trx,
    id: ImpID,
    write: (active: Transaction, proven: ImpID) => Promise<T>,
    options: Readonly<ProofOptions> = {},
  ): Promise<T | Refused> => {
    const db = transactions.read(trx);

    const current = await readImpById(db, id);

    const token = options.token;

    const proof = await imps.writeImp(
      trx,
      {
        id,
        by: () => {
          if (options.live !== undefined && current !== undefined) {
            options.caller?.checkHeld?.(options.live, current);
          }

          return Promise.resolve(null);
        },
        ...(token !== undefined && { token }),
      },
      {},
    );

    if (isRefused(proof)) {
      return proof;
    }

    return transactions.write(trx, (active) => {
      const proven = active.requireProof(proof);

      active.markMutation();

      return write(active, proven);
    });
  };

  const write = async <T>(
    target: Readonly<ImpRightsTarget>,
    work: (active: Transaction, id: ImpID, live: LiveCredential | undefined) => Promise<T>,
    options: Readonly<{
      caller?: ImpRightsCaller;
      token?: ClaimToken;
      joined?: JoinedTransaction;
    }> = {},
  ): Promise<T> => {
    const caller = options.caller;
    const id = toTagged<ImpID>(target.id);
    const name = formatImpRef({ name: target.name, project: target.project ?? null });

    const answer = await transactions.transact(async (trx) => {
      const db = transactions.read(trx);

      const live =
        caller?.caller === undefined
          ? undefined
          : await requireLiveCredential(db, caller.caller, caller.now());

      const result = await withProof(trx, id, (active, proven) => work(active, proven, live), {
        live,
        caller,
        token: options.token,
      });

      if (isRefused(result) && result.code === 'NOT_FOUND') {
        throw buildNotFoundError('imp', name);
      }

      return result;
    }, options.joined);

    if (isRefused(answer)) {
      throw new ImpClaimError(answer);
    }

    return answer;
  };

  return {
    writePolicy: (target, policy, caller) =>
      write(
        target,
        async (active, id) => {
          const previous = await readEgressPolicy(active.db, id);

          invariant(previous, 'Expected the imp whose policy is changing.');

          await writeEgressPolicy(active.db, id, policy);

          return previous;
        },
        { ...(caller !== undefined && { caller }) },
      ),
    writeExposure: (target, exposure, caller) =>
      write(target, (active, id) => writeImpExposure(active.db, id, active.atMs, exposure), {
        ...(caller !== undefined && { caller }),
      }),
    addGrant: (target, options, caller, token) =>
      write(
        target,
        (active, id, live) => createCheckedGrant(active.db, { ...options, impId: id, live }),
        { ...(caller !== undefined && { caller }), ...(token !== undefined && { token }) },
      ),
    removeGrant: (target, secret, options, caller) =>
      write(
        target,
        (active, id, live) => removeCheckedGrant(active.db, id, secret, { ...options, live }),
        { ...(caller !== undefined && { caller }) },
      ),
    copyForkGrants: (sourceId, fork, authority) =>
      write(fork, (active, id) => createForkGrants(active.db, sourceId, id, authority)),
    removeClaimedGrants: (target, token, joined) =>
      write(target, (active, id) => removeImpGrants(active.db, id), {
        token,
        ...(joined !== undefined && { joined }),
      }),
    checkRepoPins: async (grant, seen) => {
      const outcome = await transactions.transact<RepoPinOutcome>(async (trx) => {
        const checked = await checkRepoPins(transactions.read(trx), grant, seen);

        if (checked.kind !== 'add') {
          return checked;
        }

        return withProof(trx, toTagged<ImpID>(grant.impId), async (active, id) => {
          await writeRepoPins(active.db, id, grant.secretName, checked.pins);

          return { kind: 'pinned' };
        });
      });

      return isRefused(outcome) ? { kind: 'blocked', message: outcome.message } : outcome;
    },
  };
}
