import { expect, test } from 'bun:test';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { hashSecret } from '../../platform/secrets/hash-secret';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { requireMoveTicket } from './require-move-ticket';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db };
}

test('it returns the ticket row for a known ticket and its secret', async () => {
  const ctx = await setupTest();

  const row = buildMockMoveTicketRow({
    id: 'ticket-1',
    secret_sha256: hashSecret('s3cret').toString('hex'),
  });

  await writeMoveTicket(ctx.db, row);

  const checked = await requireMoveTicket(
    ctx.db,
    new Request('http://peer.test/move/commit', {
      headers: { 'imp-move-ticket': 'ticket-1.s3cret' },
    }),
  );

  expect(checked).toStrictEqual({ row, ticket: { id: 'ticket-1', secret: 's3cret' } });
});

test.each([
  ['no Imp-Move-Ticket header', {}, 'no move ticket in the Imp-Move-Ticket header'],
  ['an empty header', { 'imp-move-ticket': '' }, 'no move ticket in the Imp-Move-Ticket header'],
  [
    'a Bearer token',
    { authorization: 'Bearer ticket-1.s3cret' },
    'no move ticket in the Imp-Move-Ticket header',
  ],
  [
    'the scheme in lowercase',
    { authorization: 'impmove ticket-1.s3cret' },
    'no move ticket in the Imp-Move-Ticket header',
  ],
  [
    'a ticket with no secret',
    { 'imp-move-ticket': 'ticket-1' },
    'no move ticket in the Imp-Move-Ticket header',
  ],
  [
    'a ticket with no id',
    { 'imp-move-ticket': '.s3cret' },
    'no move ticket in the Imp-Move-Ticket header',
  ],
  [
    'a ticket with an extra part',
    { 'imp-move-ticket': 'ticket-1.s3cret.extra' },
    'no move ticket in the Imp-Move-Ticket header',
  ],
  ['an unknown ticket id', { 'imp-move-ticket': 'ticket-2.s3cret' }, 'unknown move ticket'],
  ['the wrong secret', { 'imp-move-ticket': 'ticket-1.guessed' }, 'unknown move ticket'],
  [
    'the stored hash as the secret',
    { 'imp-move-ticket': `ticket-1.${hashSecret('s3cret').toString('hex')}` },
    'unknown move ticket',
  ],
])('it refuses %s', async (_label, headers, message) => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({ id: 'ticket-1', secret_sha256: hashSecret('s3cret').toString('hex') }),
  );

  expect(
    requireMoveTicket(ctx.db, new Request('http://peer.test/move/commit', { headers })),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message });
});

test('it refuses a set ticket on the stream path as an unknown ticket', async () => {
  const ctx = await setupTest();

  await writeMoveTicket(
    ctx.db,
    buildMockMoveTicketRow({
      id: 'set-1',
      kind: 'set',
      set_secret: 's3cret',
      secret_sha256: hashSecret('s3cret').toString('hex'),
    }),
  );

  const checking = requireMoveTicket(
    ctx.db,
    new Request('http://peer.test/move/receive', {
      headers: { 'imp-move-ticket': 'set-1.s3cret' },
    }),
  );

  expect(checking).rejects.toThrowWithMessage(Error, 'unknown move ticket');
});
