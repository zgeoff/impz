import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '080_add_imp_service_ports');

  return {
    db,
    writeTicket: (id: string) =>
      runSql(
        db,
        `INSERT INTO move_send_tickets
        (id, secret_sha256, imp_id, imp_name, peer_issuer, set_name, phase, issued_at, expires_at, done_at)
        VALUES (?, ?, 'orchard', 'sapling', 'host:pine', 'set', 'committed', 10, 15, 19)`,
        [id, id],
      ),
    removeTickets: async () => {
      await runSql(db, 'DELETE FROM move_send_outcomes');
      await runSql(db, 'DELETE FROM move_send_tickets');
    },
    readHandovers: () => runSql(db, 'SELECT * FROM move_handovers ORDER BY ticket_id'),
  };
}

test('it remembers an old handover after the ticket goes', async () => {
  const ctx = await setupTest();

  await ctx.writeTicket('first');

  await runSql(ctx.db, "INSERT INTO move_send_outcomes VALUES ('first','moved',12)");
  await runMigrationsTo(ctx.db, '081_retain_handovers');

  await ctx.removeTickets();

  const handovers = await ctx.readHandovers();

  expect(handovers).toStrictEqual([{ ticket_id: 'first', imp_id: 'orchard', at_ms: 12 }]);
});

test('it keeps each new handover of an imp after its tickets go, without recording aborted ones', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '081_retain_handovers');

  await ctx.writeTicket('first');
  await ctx.writeTicket('second');
  await ctx.writeTicket('third');

  await runSql(
    ctx.db,
    "INSERT INTO move_send_outcomes VALUES ('first','moved',12),('second','aborted',13),('third','moved',14)",
  );

  await ctx.removeTickets();

  const handovers = await ctx.readHandovers();

  expect(handovers).toStrictEqual([
    { ticket_id: 'first', imp_id: 'orchard', at_ms: 12 },
    { ticket_id: 'third', imp_id: 'orchard', at_ms: 14 },
  ]);
});

test('it rolls back the handover with the decision', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '081_retain_handovers');

  await ctx.writeTicket('cut');

  await expect(
    ctx.db.transaction().execute(async (trx) => {
      await runSql(trx, "INSERT INTO move_send_outcomes VALUES ('cut','moved',12)");

      throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');

  const handovers = await ctx.readHandovers();

  expect(handovers).toStrictEqual([]);
});

test.each(['DELETE FROM move_handovers', "UPDATE move_handovers SET imp_id='another'"])(
  'it prevents changes to the handover of a ticket that is gone through %s',
  async (statement) => {
    const ctx = await setupTest();

    await runMigrationsTo(ctx.db, '081_retain_handovers');

    await ctx.writeTicket('first');

    await runSql(ctx.db, "INSERT INTO move_send_outcomes VALUES ('first','moved',12)");

    await ctx.removeTickets();

    await expect(runSql(ctx.db, statement)).rejects.toThrow('handover history');
  },
);
