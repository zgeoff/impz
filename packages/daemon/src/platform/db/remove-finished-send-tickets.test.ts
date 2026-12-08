import { expect, test } from 'bun:test';
import { createTestArtifactSets } from '../../test-utils/imp-ops/create-test-artifact-sets';
import { removeFinishedSendTickets } from './remove-finished-send-tickets';

async function setupTest() {
  const sets = await createTestArtifactSets();

  return {
    db: sets.db,
    insertAbortedTickets: async (count: number) => {
      const ids = Array.from({ length: count }, (_, index) => `t${index}`);

      for (let start = 0; start < ids.length; start += 100) {
        const batch = ids.slice(start, start + 100);

        await sets.db
          .insertInto('move_send_tickets')
          .values(
            batch.map((id) => ({
              id,
              secret_sha256: `secret-${id}`,
              imp_id: 'imp-1',
              imp_name: 'alpha',
              imp_project: null,
              peer_issuer: 'issuer',
              set_name: 'set',
              phase: 'open' as const,
              issued_at: 1,
              expires_at: 10,
              done_requested_at: null,
              done_at: null,
            })),
          )
          .execute();

        await sets.db
          .insertInto('move_send_outcomes')
          .values(batch.map((id) => ({ ticket_id: id, outcome: 'aborted' as const, at_ms: 5 })))
          .execute();
      }
    },
    countTickets: async () => {
      const tickets = await sets.db.selectFrom('move_send_tickets').select('id').execute();

      return tickets.length;
    },
  };
}

test('it removes every finished ticket of a backlog larger than the variable limit of one statement', async () => {
  const ctx = await setupTest();

  await ctx.insertAbortedTickets(250_001);

  const removed = await removeFinishedSendTickets(ctx.db, () => 100);

  expect({ removed, left: await ctx.countTickets() }).toStrictEqual({ removed: 250_001, left: 0 });
});
