import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { writeMoveSend } from '../../platform/db/read-move-send';
import { parseOpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { buildMockMoveSendRow } from '../../test-utils/imp-ops/build-mock-move-send-row';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { SET_READ_TTL_MS, createSetReader } from './create-set-reader';

async function setupTest() {
  const database = await createTestDatabase();

  const readSetFor = createSetReader(database.db);

  return {
    db: database.db,
    readSet: (text: string) => {
      const ticket = parseOpaqueToken('', text);

      invariant(ticket !== null, 'the test ticket parses');

      return readSetFor(ticket);
    },
  };
}

test('it names the set and the issuer of the open send that holds the ticket', async () => {
  const ctx = await setupTest();

  await writeMoveSend(
    ctx.db,
    buildMockMoveSendRow({ ticket: 't1.secret', peer_issuer: 'host:abc', created_at: 1000 }),
  );

  const reader = await ctx.readSet('t1.secret');

  expect(reader).toStrictEqual({
    setName: 'move/t1',
    issuer: 'host:abc',
    expiresAtMs: 1000 + SET_READ_TTL_MS,
  });
});

test.each([
  { name: 'the secret differs', ticket: 't1.other' },
  { name: 'no send holds the id', ticket: 't2.secret' },
])('it reads no set when $name', async (row) => {
  const ctx = await setupTest();

  await writeMoveSend(
    ctx.db,
    buildMockMoveSendRow({ ticket: 't1.secret', peer_issuer: 'host:abc' }),
  );

  const reader = await ctx.readSet(row.ticket);

  expect(reader).toBeNull();
});

test('it reads no set from a send that has no peer issuer', async () => {
  const ctx = await setupTest();

  await writeMoveSend(ctx.db, buildMockMoveSendRow({ ticket: 't1.secret', peer_issuer: null }));

  const reader = await ctx.readSet('t1.secret');

  expect(reader).toBeNull();
});
