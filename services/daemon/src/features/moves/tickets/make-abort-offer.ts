import { formatImpRef } from '@impz/api';
import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { Refused } from '../../../core/tables/refused';
import type { ImpID, Trx } from '../../../core/tables/types';
import type { SendTicket, SenderDeps } from './types';

type AbortDeps = Pick<
  SenderDeps,
  'tables' | 'departures' | 'files' | 'buildHolder' | 'buildToken' | 'log'
>;

export type AbortOffer = ReturnType<typeof makeAbortOffer>;

// Gives a move up in the transaction of the caller, which has read that the imp isn't handed over.
// The imp is free in the same commit, and stays as it is: running if nothing stopped it yet.
export function makeAbortOffer(deps: AbortDeps) {
  return async (
    trx: Trx,
    row: SendTicket,
    why: Readonly<Pick<Refused, 'code' | 'message'>>,
    atMs: number,
  ): Promise<Refused | null> => {
    const id = toTagged<ImpID>(row.impID);

    const freed = await deps.departures.writeImp(
      trx,
      { id, by: 'impd', token: deps.buildToken(`leaving/${row.id}`) },
      { claim: null },
    );

    if (isRefused(freed)) {
      return freed;
    }

    await deps.files.dropFiles(trx, { holder: deps.buildHolder(row.id) });

    await deps.tables.put(trx, 'send_tickets', {
      ...row,
      phase: 'aborted',
      why: JSON.stringify({ code: why.code, message: why.message }),
      moveIndex: null,
      changedAtMs: atMs,
    });

    await deps.departures.appendEvent(trx, id, 'MoveAborted');

    deps.log.warn('{imp} stays here: {why}', {
      ticket: row.id,
      imp: formatImpRef({ name: row.impName, project: row.impProject }),
      why: why.message,
    });

    return null;
  };
}
