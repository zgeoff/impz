import { expect, test } from 'bun:test';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import {
  claimMoveTicketSet,
  listMoveTickets,
  readMoveTicket,
  removeMoveTickets,
  updateMoveTicket,
  writeMoveTicket,
} from './read-move-ticket';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db };
}

test('#readMoveTicket reads the ticket it wrote', async () => {
  const ctx = await setupTest();

  const row = buildMockMoveTicketRow({ id: 'ticket-1' });

  await writeMoveTicket(ctx.db, row);

  const found = await readMoveTicket(ctx.db, 'ticket-1');

  expect(found).toStrictEqual(row);
});

test('#readMoveTicket finds nothing for an unknown ticket', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ id: 'ticket-1' }));

  const found = await readMoveTicket(ctx.db, 'ticket-2');

  expect(found).toBeUndefined();
});

test('#listMoveTickets lists every ticket', async () => {
  const ctx = await setupTest();

  const first = buildMockMoveTicketRow();
  const second = buildMockMoveTicketRow();

  await writeMoveTicket(ctx.db, first);
  await writeMoveTicket(ctx.db, second);

  const rows = await listMoveTickets(ctx.db);

  expect(rows).toIncludeSameMembers([first, second]);
});

test('#updateMoveTicket sets the fields it is given', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ id: 'ticket-1', slot: 3 }));
  await updateMoveTicket(ctx.db, 'ticket-1', { receipt: '{}', commit_until: 90_000, slot: null });

  const found = await readMoveTicket(ctx.db, 'ticket-1');

  expect(found).toMatchObject({ receipt: '{}', commit_until: 90_000, slot: null });
});

test('#claimMoveTicketSet marks a set ticket read before its first-read deadline', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 'ticket-1', kind: 'set', stream_by: 10_000 }),
  );

  const claimedAt = await claimMoveTicketSet(ctx.db, 'ticket-1', 5000);

  expect(claimedAt).toBe(5000);
});

test('#claimMoveTicketSet leaves a set ticket unread when its first-read deadline has passed', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 'ticket-1', kind: 'set', stream_by: 10_000 }),
  );

  const claimedAt = await claimMoveTicketSet(ctx.db, 'ticket-1', 10_001);
  const found = await readMoveTicket(ctx.db, 'ticket-1');

  expect({ claimedAt, usedAt: found?.stream_used_at }).toStrictEqual({
    claimedAt: undefined,
    usedAt: null,
  });
});

test('#removeMoveTickets removes the ticket and every other ticket of its imp', async () => {
  const ctx = await setupTest();

  const other = buildMockMoveTicketRow({ id: 'other', imp_id: 'imp-2' });

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ id: 'first', imp_id: 'imp-1' }));
  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ id: 'reissued', imp_id: 'imp-1' }));
  await writeMoveTicket(ctx.db, other);
  await removeMoveTickets(ctx.db, 'first', 'imp-1');

  const rows = await listMoveTickets(ctx.db);

  expect(rows).toStrictEqual([other]);
});

test('#removeMoveTickets removes only the ticket when it names no imp', async () => {
  const ctx = await setupTest();

  const other = buildMockMoveTicketRow({ id: 'other' });

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ id: 'first' }));
  await writeMoveTicket(ctx.db, other);
  await removeMoveTickets(ctx.db, 'first', null);

  const rows = await listMoveTickets(ctx.db);

  expect(rows).toStrictEqual([other]);
});
