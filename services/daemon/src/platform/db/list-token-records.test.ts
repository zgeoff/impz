import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../test-utils/identity/build-mock-token-ssh-key-record';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import {
  listTokenRecords,
  listTokenSshKeyRecords,
  removeTokenRecord,
  removeTokenSshKeyRecord,
  updateTokenRecord,
  writeTokenRecord,
  writeTokenSshKeyRecord,
} from './list-token-records';
import { requireLiveCredential } from './require-live-credential';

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

test('#updateTokenRecord refuses a caller whose token row is gone, and changes nothing', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ imageRefPrefix: null });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const updating = updateTokenRecord(ctx.db, token.id, {
    imageRefPrefix: 'registry.example.test/team',
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(updating).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([updating]);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((each) => each.imageRefPrefix)).toStrictEqual([null]);
});

test('#updateTokenRecord reads the caller first in the transaction that writes the token', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await updateTokenRecord(ctx.db, token.id, {
    imageRefPrefix: 'registry.example.test/team',
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('tokens').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeTokenRecord refuses a caller whose token row is gone, and removes nothing', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = removeTokenRecord(ctx.db, token.id, (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([removing]);

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens.map((each) => each.id)).toStrictEqual([token.id]);
});

test('#removeTokenRecord reads the caller first in the transaction that removes the token', async () => {
  const ctx = await setupTest();

  const caller = buildMockTokenRecord();
  const victim = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, caller, []);
  await writeTokenRecord(ctx.db, victim, []);

  const principal = buildMockPrincipal({ credentialId: caller.id, revokedBy: [caller.id] });
  const log = buildStatementLog(ctx.db);

  await removeTokenRecord(ctx.db, victim.id, (queries = ctx.db) =>
    requireLiveCredential(queries, principal, Date.now()),
  );

  expect(log.readWriteTransaction('tokens').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeTokenRecord lets a caller remove its own token', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const principal = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });

  await removeTokenRecord(ctx.db, token.id, (queries = ctx.db) =>
    requireLiveCredential(queries, principal, Date.now()),
  );

  const tokens = await listTokenRecords(ctx.db);

  expect(tokens).toStrictEqual([]);
});

test('#writeTokenSshKeyRecord refuses a caller whose token row is gone, and writes no key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const writing = writeTokenSshKeyRecord(
    ctx.db,
    buildMockTokenSshKeyRecord({ tokenId: token.id }),
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(writing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([writing]);

  const keys = await listTokenSshKeyRecords(ctx.db);

  expect(keys).toStrictEqual([]);
});

test('#writeTokenSshKeyRecord reads the caller first in the transaction that writes the key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await writeTokenSshKeyRecord(
    ctx.db,
    buildMockTokenSshKeyRecord({ tokenId: token.id }),
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('token_ssh_keys').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeTokenSshKeyRecord refuses a caller whose token row is gone, and removes no key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.db, token, [key]);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = removeTokenSshKeyRecord(ctx.db, key.id, (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([removing]);

  const keys = await listTokenSshKeyRecords(ctx.db);

  expect(keys.map((each) => each.id)).toStrictEqual([key.id]);
});

test('#removeTokenSshKeyRecord reads the caller first in the transaction that removes the key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.db, token, [key]);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await removeTokenSshKeyRecord(ctx.db, key.id, (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('token_ssh_keys').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});
