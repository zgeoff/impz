import { expect, test } from 'bun:test';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { buildMockTokenRecord } from '../../../test-utils/services/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../../test-utils/services/build-mock-token-ssh-key-record';
import { makeTokenCheck } from '../../../test-utils/services/make-token-check';
import {
  listTokenRecords,
  listTokenSshKeyRecords,
  removeTokenRecord,
  removeTokenSshKeyRecord,
  updateTokenRecord,
  writeTokenRecord,
  writeTokenSshKeyRecord,
} from './list-token-records';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db, storage: await openStandaloneAccessTables(database.db) };
}

test('#removeTokenRecord removes the token and its SSH keys', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, [buildMockTokenSshKeyRecord({ tokenId: token.id })]);
  await removeTokenRecord(ctx.storage, token.id);

  expect({
    tokens: await listTokenRecords(ctx.storage),
    keys: await listTokenSshKeyRecords(ctx.storage),
  }).toStrictEqual({ tokens: [], keys: [] });
});

test('#removeTokenRecord never removes another token', async () => {
  const ctx = await setupTest();

  const gone = buildMockTokenRecord();
  const kept = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, gone, []);
  await writeTokenRecord(ctx.storage, kept, []);
  await removeTokenRecord(ctx.storage, gone.id);

  const tokens = await listTokenRecords(ctx.storage);

  expect(tokens.map((token) => token.id)).toStrictEqual([kept.id]);
});

test('#listTokenRecords reads back the grants a token was written with', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ grants: [{ scope: 'exec', on: { projects: ['shop'] } }] });

  await writeTokenRecord(ctx.storage, token, []);

  const tokens = await listTokenRecords(ctx.storage);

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

  await writeTokenRecord(ctx.storage, bad, []);
  await writeTokenRecord(ctx.storage, good, []);
  await runSql(ctx.db, 'UPDATE tokens SET grants = ? WHERE id = ?', [stored, bad.id]);

  const tokens = await listTokenRecords(ctx.storage);

  expect(tokens.map((each) => each.name)).toStrictEqual(['good']);
});

test('#updateTokenRecord refuses a caller whose token row is gone, and changes nothing', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ imageRefPrefix: null });

  await writeTokenRecord(ctx.storage, token, []);

  const updating = updateTokenRecord(ctx.storage, token.id, {
    imageRefPrefix: 'registry.example.test/team',
    by: makeTokenCheck(ctx.storage, 'gone'),
  });

  await expect(updating).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const tokens = await listTokenRecords(ctx.storage);

  expect(tokens.map((each) => each.imageRefPrefix)).toStrictEqual([null]);
});

test('#updateTokenRecord reads the caller first in the transaction that writes the token', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const log = buildStatementLog(ctx.db);

  await updateTokenRecord(ctx.storage, token.id, {
    imageRefPrefix: 'registry.example.test/team',

    // a read of another table than the token's own, so the two can't be taken for each other
    by: async (trx) => {
      await ctx.storage.tables.select(trx).from('token_ssh_keys').list();

      return null;
    },
  });

  expect(log.readWriteTransaction('tokens').slice(0, 3)).toStrictEqual([
    'begin',
    expect.stringMatching(/from "token_ssh_keys"/u),
    expect.stringMatching(/^select \* from "tokens" where "id" is/u),
  ]);
});

test('#removeTokenRecord refuses a caller whose token row is gone, and removes nothing', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const removing = removeTokenRecord(ctx.storage, token.id, makeTokenCheck(ctx.storage, 'gone'));

  await expect(removing).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const tokens = await listTokenRecords(ctx.storage);

  expect(tokens.map((each) => each.id)).toStrictEqual([token.id]);
});

test('#removeTokenRecord reads the caller first in the transaction that removes the token', async () => {
  const ctx = await setupTest();

  const caller = buildMockTokenRecord();
  const victim = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, caller, []);
  await writeTokenRecord(ctx.storage, victim, []);

  const log = buildStatementLog(ctx.db);

  await removeTokenRecord(ctx.storage, victim.id, makeTokenCheck(ctx.storage, caller.id));

  expect(log.readWriteTransaction('tokens').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" is/u),
  ]);
});

test('#removeTokenRecord lets a caller remove its own token', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);
  await removeTokenRecord(ctx.storage, token.id, makeTokenCheck(ctx.storage, token.id));

  const tokens = await listTokenRecords(ctx.storage);

  expect(tokens).toStrictEqual([]);
});

test('#writeTokenSshKeyRecord refuses a caller whose token row is gone, and writes no key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const writing = writeTokenSshKeyRecord(
    ctx.storage,
    buildMockTokenSshKeyRecord({ tokenId: token.id }),
    makeTokenCheck(ctx.storage, 'gone'),
  );

  await expect(writing).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const keys = await listTokenSshKeyRecords(ctx.storage);

  expect(keys).toStrictEqual([]);
});

test('#writeTokenSshKeyRecord reads the caller first in the transaction that writes the key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.storage, token, []);

  const log = buildStatementLog(ctx.db);

  await writeTokenSshKeyRecord(
    ctx.storage,
    buildMockTokenSshKeyRecord({ tokenId: token.id }),
    makeTokenCheck(ctx.storage, token.id),
  );

  expect(log.readWriteTransaction('token_ssh_keys').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" is/u),
  ]);
});

test('#removeTokenSshKeyRecord refuses a caller whose token row is gone, and removes no key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.storage, token, [key]);

  const removing = removeTokenSshKeyRecord(
    ctx.storage,
    key.id,
    makeTokenCheck(ctx.storage, 'gone'),
  );

  await expect(removing).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const keys = await listTokenSshKeyRecords(ctx.storage);

  expect(keys.map((each) => each.id)).toStrictEqual([key.id]);
});

test('#removeTokenSshKeyRecord reads the caller first in the transaction that removes the key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.storage, token, [key]);

  const log = buildStatementLog(ctx.db);

  await removeTokenSshKeyRecord(ctx.storage, key.id, makeTokenCheck(ctx.storage, token.id));

  expect(log.readWriteTransaction('token_ssh_keys').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" is/u),
  ]);
});
