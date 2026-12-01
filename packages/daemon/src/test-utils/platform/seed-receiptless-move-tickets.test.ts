import { expect, test } from 'bun:test';
import { listMoveTickets, writeMoveTicket } from '../../platform/db/read-move-ticket';
import { buildMockMoveTicketRow } from '../imp-ops/build-mock-move-ticket-row';
import { createTestDatabase } from './create-test-database';
import { seedReceiptlessMoveTickets } from './seed-receiptless-move-tickets';

test('it clears the receipt of every move ticket', async () => {
  const ctx = await createTestDatabase();

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ receipt: 'one' }));
  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ receipt: 'two' }));
  await seedReceiptlessMoveTickets(ctx);

  const tickets = await listMoveTickets(ctx.db);

  expect(tickets.map((ticket) => ticket.receipt)).toStrictEqual([null, null]);
});
