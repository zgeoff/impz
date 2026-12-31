import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type {
  ImpRightsCaller,
  ImpRightsTarget,
  ImpRightsWriter,
} from '../../platform/db/imp-rights-writer';
import { readImpById, writeImpExposure } from '../../platform/db/list-imps';
import { readEgressPolicy, writeEgressPolicy } from '../../platform/db/read-egress-policy';
import type { LiveCredential, RequireLiveCredential } from '../../platform/db/types';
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
}

export function createImpRightsWriter(
  transactions: Transactions,
  imps: Pick<ImpWriter, 'writeImp'>,
  requireLiveCredential: RequireLiveCredential,
): ImpRightsWriter {
  const withProof = async <T>(
    trx: Trx,
    id: ImpID,
    write: (active: Transaction, proven: ImpID) => Promise<T>,
    options: Readonly<ProofOptions>,
  ): Promise<T | Refused> => {
    const db = transactions.read(trx);

    const current = await readImpById(db, id);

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
    work: (active: Transaction, id: ImpID) => Promise<T>,
    caller?: ImpRightsCaller,
  ): Promise<T> => {
    const id = toTagged<ImpID>(target.id);
    const name = formatImpRef({ name: target.name, project: target.project ?? null });

    const answer = await transactions.transact(async (trx) => {
      const db = transactions.read(trx);

      const live =
        caller?.caller === undefined
          ? undefined
          : await requireLiveCredential(db, caller.caller, caller.now());

      const result = await withProof(trx, id, work, { live, caller });

      if (isRefused(result) && result.code === 'NOT_FOUND') {
        throw buildNotFoundError('imp', name);
      }

      return result;
    });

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
        caller,
      ),
    writeExposure: (target, exposure, caller) =>
      write(target, (active, id) => writeImpExposure(active.db, id, active.atMs, exposure), caller),
  };
}
