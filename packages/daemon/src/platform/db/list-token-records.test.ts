import { expect, test } from 'bun:test';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../test-utils/identity/build-mock-token-ssh-key-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import {
  listTokenRecords,
  listTokenSshKeyRecords,
  removeTokenRecord,
  writeTokenRecord,
} from './list-token-records';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db };
}

test('#removeTokenRecord removes the token and its SSH keys', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, [buildMockTokenSshKeyRecord({ tokenId: token.id })]);
  await removeTokenRecord(ctx.db, token.id);

  expect({
    tokens: await listTokenRecords(ctx.db),
    keys: await listTokenSshKeyRecords(ctx.db),
  }).toStrictEqual({ tokens: [], keys: [] });
});

test('#removeTokenRecord never removes another token', async () => {
  const ctx = await setupTest();

  const gone = buildMockTokenRecord();
  const kept = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, gone, []);
  await writeTokenRecord(ctx.db, kept, []);
  await removeTokenRecord(ctx.db, gone.id);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((token) => token.id)).toStrictEqual([kept.id]);
});

test('#listTokenRecords reads back the grants a token was written with', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ grants: [{ scope: 'exec', on: { projects: ['shop'] } }] });

  await writeTokenRecord(ctx.db, token, []);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((each) => each.grants)).toStrictEqual([
    [{ scope: 'exec', on: { projects: ['shop'] } }],
  ]);
});

test.each([
  ['text that is not JSON', '[{"scope"'],
  ['JSON of the wrong shape', '[{"scope":"admin"}]'],
  ['an empty list', '[]'],
])('#listTokenRecords leaves out a token whose grants are %s', async (_label, stored) => {
  const ctx = await setupTest();

  const bad = buildMockTokenRecord({ name: 'bad' });
  const good = buildMockTokenRecord({ name: 'good' });

  await writeTokenRecord(ctx.db, bad, []);
  await writeTokenRecord(ctx.db, good, []);
  await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE id = ?', [stored, bad.id]);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((each) => each.name)).toStrictEqual(['good']);
});
