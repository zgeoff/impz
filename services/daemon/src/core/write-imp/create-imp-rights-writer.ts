import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import type { ImpRightsWriter } from '../../platform/db/imp-rights-writer';
import { readImpById } from '../../platform/db/list-imps';
import {
  buildBuilderError,
  buildMovingError,
  buildNotFoundError,
} from '../../platform/errors/build-not-found-error';
import { ImpClaimError } from '../claims/imp-claim-error';
import type { Transactions } from '../tables/create-transactions';
import { isRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import { buildMoveClaim } from './build-move-claim';
import type { ImpWriter } from './imp-writer';

export function createImpRightsWriter(
  transactions: Transactions,
  imps: Pick<ImpWriter, 'writeImp'>,
): ImpRightsWriter {
  return async (target, write, options) => {
    const name = formatImpRef({ name: target.name, project: target.project ?? null });

    const answer = await transactions.transact(async (trx) => {
      const db = transactions.read(trx);

      await options?.check?.(db);

      const id = toTagged<ImpID>(target.id);
      const ticket = options?.receivingTicket;
      const token = ticket === undefined ? undefined : buildMoveClaim('receiving', ticket).token;

      const proof = await imps.writeImp(
        trx,
        { id, by: 'impd', ...(token !== undefined && { token }) },
        {},
      );

      if (isRefused(proof)) {
        if (proof.code === 'NOT_FOUND') {
          throw buildNotFoundError('imp', name);
        }

        const current = await readImpById(db, id);

        if (
          current !== undefined &&
          current.moveState !== null &&
          current.claim === undefined &&
          token === undefined
        ) {
          throw buildMovingError(name);
        }

        return proof;
      }

      return transactions.write(trx, async (active) => {
        const impID = active.requireProof(proof);

        const current = await readImpById(active.db, impID);

        if (current?.kind === 'builder') {
          throw buildBuilderError(name);
        }

        active.markMutation();

        return write(active.db, impID, active.atMs);
      });
    });

    if (isRefused(answer)) {
      throw new ImpClaimError(answer);
    }

    return answer;
  };
}
