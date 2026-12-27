import { expect, mock, test } from 'bun:test';
import { createTestArtifactSets } from '../../test-utils/imp-ops/create-test-artifact-sets';
import { runSql } from '../../test-utils/platform/run-sql';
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

        await sets.db
          .insertInto('move_send_reads')
          .values(batch.map((id) => ({ ticket_id: id, digest: `sha256:${id}` })))
          .execute();
      }
    },
    skipDeletesOf: (table: 'move_send_reads' | 'move_send_outcomes' | 'move_send_tickets') =>
      runSql(
        sets.db,
        `CREATE TRIGGER skip_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(IGNORE); END`,
      ),
    countReads: async () => {
      const reads = await sets.db.selectFrom('move_send_reads').select('ticket_id').execute();

      return reads.length;
    },
    countOutcomes: async () => {
      const outcomes = await sets.db.selectFrom('move_send_outcomes').select('ticket_id').execute();

      return outcomes.length;
    },
    countTickets: async () => {
      const tickets = await sets.db.selectFrom('move_send_tickets').select('id').execute();

      return tickets.length;
    },
  };
}

test('it removes every finished ticket of a backlog larger than one batch', async () => {
  const ctx = await setupTest();

  await ctx.insertAbortedTickets(251);

  // each batch reads the cutoff once: five full batches of 50 and one of 1
  const readCutoffMs = mock(() => 100);

  const removed = await removeFinishedSendTickets(
    ctx.db,
    readCutoffMs,
    () => Promise.resolve(true),
    50,
  );

  expect({
    removed,
    left: await ctx.countTickets(),
    batches: readCutoffMs.mock.calls.length,
  }).toStrictEqual({ removed: 251, left: 0, batches: 6 });
});

test.each([
  { table: 'move_send_reads' as const, message: 'a prune left reads behind' },
  { table: 'move_send_outcomes' as const, message: 'a prune left outcomes behind' },
  { table: 'move_send_tickets' as const, message: 'a prune left tickets behind' },
])('it rolls the batch back when its delete from $table removes no row', async (row) => {
  const ctx = await setupTest();

  await ctx.insertAbortedTickets(3);
  await ctx.skipDeletesOf(row.table);

  const removing = removeFinishedSendTickets(
    ctx.db,
    () => 100,
    () => Promise.resolve(true),
  );

  await expect(removing).rejects.toThrow(row.message);

  expect({
    tickets: await ctx.countTickets(),
    outcomes: await ctx.countOutcomes(),
    reads: await ctx.countReads(),
  }).toStrictEqual({ tickets: 3, outcomes: 3, reads: 3 });
});

test('it skips an unresolved holder and prunes later batches', async () => {
  const ctx = await setupTest();

  await ctx.insertAbortedTickets(3);

  const removed = await removeFinishedSendTickets(
    ctx.db,
    () => 100,
    (_trx, id) => Promise.resolve(id !== 't0'),
    1,
  );

  const left = await ctx.db.selectFrom('move_send_tickets').select('id').execute();

  expect({ removed, left }).toStrictEqual({ removed: 2, left: [{ id: 't0' }] });
});
