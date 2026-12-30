import invariant from 'tiny-invariant';
import { updateImpCommitted } from '../../core/state/update-imp-committed';
import type { MoveClaims } from '../../features/moves/move-claims';
import { logNotKept, removeUnkeptSetGrants } from '../../features/moves/remove-unkept-set-grants';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import { readMoveTicket, updateMoveTicket } from '../../platform/db/read-move-ticket';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { withImpSavepoint } from '../../platform/db/with-imp-transaction';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { SetMoveReceiveParts } from './types';

export async function readReceivingImp(db: ImpDatabase, row: Readonly<MoveTicketRow>) {
  const received = row.imp_id === null ? undefined : await readImpById(db, row.imp_id);

  invariant(
    received?.moveState !== 'receiving' || received.moveTicketId === row.id,
    `the received imp of ticket ${row.id} is the staged copy of another ticket`,
  );

  return received?.moveTicketId === row.id ? received : undefined;
}

// Makes the ticket's received imp runnable once the sender has recorded `moved`. A commit that
// landed already is left as it is, and another ticket's staged copy with the same ID is refused.
export async function commitReceivedImp(
  deps: Readonly<{
    claims: Pick<MoveClaims, 'buildToken' | 'writeClaim'>;
    db: ImpDatabase;
    parts: Pick<SetMoveReceiveParts, 'imps' | 'onCommitted' | 'now' | 'sleepMemory' | 'grants'>;
  }>,
  row: Readonly<MoveTicketRow>,
): Promise<void> {
  if (row.committed_at !== null) {
    return;
  }

  if (row.imp_id === null) {
    throw new Error(`the ticket ${row.id} names no imp to commit`);
  }

  const key = `arriving/${row.id}`;
  const token = deps.claims.buildToken(key);

  await deps.parts.imps.withImpId(
    row.imp_id,
    async (imp) => {
      if (imp === undefined) {
        throw new Error(`the received imp of ${row.id} is gone`);
      }

      invariant(
        imp.moveTicketId === row.id,
        `the received imp ${imp.id} is the staged copy of another ticket`,
      );

      const isWarm = row.warm !== null;

      if (
        isWarm &&
        imp.moveState === 'receiving' &&
        (await deps.parts.sleepMemory.read(imp.id)) === null
      ) {
        throw new Error(`the received memory of ${row.id} is not complete`);
      }

      if (imp.moveState === 'receiving') {
        const grants: { removal?: Awaited<ReturnType<typeof removeUnkeptSetGrants>> } = {};
        const committedAt = deps.parts.now();

        await updateImpCommitted(deps.db, imp.id, committedAt, {
          isWarm,
          prepare: async (trx, staged) => {
            const ticket = await readMoveTicket(trx, row.id);

            invariant(
              ticket?.imp_id === staged.id && staged.moveTicketId === ticket.id,
              'The receive no longer owns this imp.',
            );

            if (ticket.committed_at !== null) {
              return false;
            }

            await withImpSavepoint(trx, async (joined) => {
              grants.removal = await removeUnkeptSetGrants(
                { db: trx, grants: deps.parts.grants },
                staged,
                ticket,
                { token, joined },
              );
            });

            return true;
          },
          complete: async (trx, staged) => {
            await deps.claims.writeClaim(trx, staged, key, null);

            await updateMoveTicket(trx, row.id, { committed_at: committedAt });
          },
        });

        if (grants.removal?.kind === 'removed') {
          for (const secret of grants.removal.secrets) {
            logNotKept(imp.name, secret, grants.removal.reason);
          }
        }

        deps.parts.onCommitted(row.name);

        getImpdLogger('move').with({ imp: row.name }).info('committed; it lives here now');
      }
    },
    { token },
  );
}
