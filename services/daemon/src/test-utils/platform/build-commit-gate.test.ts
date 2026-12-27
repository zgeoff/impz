import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { updateMoveTicket } from '../../platform/db/read-move-ticket';
import { buildCommitGate } from './build-commit-gate';
import { createTestDatabase } from './create-test-database';

test('it holds the caller of a transaction that updates the table after the transaction commits', async () => {
  // the gate comes first, so its release runs before the database closes
  const gate = buildCommitGate('move_tickets');

  const testDatabase = await createTestDatabase();

  const gated = gate.wrap(testDatabase.db);

  testDatabase.db.sqlite.run('CREATE TABLE commit_probe (id INTEGER)');

  const held = gated.transaction().execute(async (trx) => {
    await sql`INSERT INTO commit_probe (id) VALUES (1)`.execute(trx);

    await updateMoveTicket(trx, 'ticket-1', { stream_used_at: 0 });
  });

  await gate.reached;

  const rows = await sql`SELECT id FROM commit_probe`.execute(testDatabase.db);

  expect({ rows: rows.rows, held: Bun.peek.status(held) }).toStrictEqual({
    rows: [{ id: 1 }],
    held: 'pending',
  });
});

test('it hands the held transaction’s result to its caller after release', async () => {
  const gate = buildCommitGate('move_tickets');

  const testDatabase = await createTestDatabase();

  const gated = gate.wrap(testDatabase.db);

  const held = gated.transaction().execute(async (trx) => {
    await updateMoveTicket(trx, 'ticket-1', { stream_used_at: 0 });

    return 'updated';
  });

  await gate.reached;

  gate.release();

  await expect(held).resolves.toBe('updated');
});

test('it lets a transaction that only reads the table finish', async () => {
  const testDatabase = await createTestDatabase();

  const gate = buildCommitGate('move_tickets');
  const gated = gate.wrap(testDatabase.db);

  const rows = await gated
    .transaction()
    .execute((trx) => trx.selectFrom('move_tickets').select('id').execute());

  expect(rows).toStrictEqual([]);
  expect(Bun.peek.status(gate.reached)).toBe('pending');
});

test('it holds only the first transaction that updates the table', async () => {
  const gate = buildCommitGate('move_tickets');

  const testDatabase = await createTestDatabase();

  const gated = gate.wrap(testDatabase.db);

  const held = gated
    .transaction()
    .execute((trx) => updateMoveTicket(trx, 'ticket-1', { stream_used_at: 0 }));

  await gate.reached;

  const second = await gated.transaction().execute(async (trx) => {
    await updateMoveTicket(trx, 'ticket-2', { stream_used_at: 0 });

    return 'updated';
  });

  expect({ second, held: Bun.peek.status(held) }).toStrictEqual({
    second: 'updated',
    held: 'pending',
  });
});

test('it keeps the wrapped database’s event log', async () => {
  const testDatabase = await createTestDatabase();

  const gate = buildCommitGate('move_tickets');

  expect(gate.wrap(testDatabase.db).log).toBe(testDatabase.db.log);
});

test('it pauses before commit when requested', async () => {
  const gate = buildCommitGate('move_tickets', 'before');

  const testDatabase = await createTestDatabase();

  const gated = gate.wrap(testDatabase.db);

  const held = gated.transaction().execute(async (trx) => {
    await updateMoveTicket(trx, 'ticket-1', { stream_used_at: 0 });

    return 'updated';
  });

  await gate.reached;

  const inside = testDatabase.db.sqlite.inTransaction;

  gate.release();

  const result = await held;

  expect({ inside, result }).toStrictEqual({ inside: true, result: 'updated' });
});
