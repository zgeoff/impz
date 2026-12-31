import invariant from 'tiny-invariant';
import { updateImpCommitted } from '../../core/state/update-imp-committed';
import { dropUnkeptGrants } from '../../features/moves/drop-unkept-grants';
import { logUnkeptGrants } from '../../features/moves/log-unkept-grants';
import type { MoveClaims } from '../../features/moves/move-claims';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket, updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SkippedGrant } from '../../services/secrets-and-grants/grants/types';
import type { SetMoveReceiveParts } from './types';

export async function readReceivingImp(db: ImpDatabase, row: Readonly<MoveTicketRow>) {
  const received = row.imp_id === null ? undefined : await readImpById(db, row.imp_id);

  invariant(
    received?.moveState !== 'receiving' || received.moveTicketId === row.id,
    `the received imp of ticket ${row.id} is the staged copy of another ticket`,
  );

  return received?.moveTicketId === row.id ? received : undefined;
}

// Makes the ticket's received imp runnable once the sender has recorded `moved`. The imp's claim
// ends in the transaction that marks the ticket committed, so a repeat finds the ticket's mark.
export async function commitReceivedImp(
  deps: Readonly<{
    claims: Pick<MoveClaims, 'buildToken' | 'writeClaim'>;
    db: ImpDatabase;
    parts: Pick<SetMoveReceiveParts, 'imps' | 'grants' | 'onCommitted' | 'now' | 'sleepMemory'>;
  }>,
  row: Readonly<MoveTicketRow>,
): Promise<void> {
  const ticket = await readMoveTicket(deps.db, row.id);

  if (typeof ticket?.committed_at === 'number') {
    return;
  }

  if (row.imp_id === null) {
    throw new Error(`the ticket ${row.id} names no imp to commit`);
  }

  const key = `arriving/${row.id}`;

  await deps.parts.imps.withImpId(
    row.imp_id,
    async (imp) => {
      if (imp === undefined) {
        throw new Error(`the received imp of ${row.id} is gone`);
      }

      const isWarm = row.warm !== null;

      if (isWarm && (await deps.parts.sleepMemory.read(imp.id)) === null) {
        throw new Error(`the received memory of ${row.id} is not complete`);
      }

      const committedAt = deps.parts.now();
      const committed: { unkept: readonly SkippedGrant[] } = { unkept: [] };

      await updateImpCommitted(deps.db, imp.id, committedAt, {
        isWarm,
        endClaim: async (trx, staged) => {
          committed.unkept = await dropUnkeptGrants(deps.parts.grants, trx, staged.id, row);

          await deps.claims.writeClaim(trx, staged, key, null);

          await updateMoveTicket(trx, row.id, { committed_at: committedAt });
        },
      });

      logUnkeptGrants(row.name, committed.unkept);

      deps.parts.onCommitted(row.name);

      getImpdLogger('move').with({ imp: row.name }).info('committed; it lives here now');
    },
    { token: deps.claims.buildToken(key) },
  );
}
