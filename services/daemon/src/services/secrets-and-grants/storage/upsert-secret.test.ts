import { expect, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { createImp } from '../../../platform/db/list-imps';
import { buildMockPrincipal } from '../../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/identity/build-mock-token-record';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedGrant } from '../../../test-utils/secrets/seed-grant';
import { requireLiveCredential } from '../../access/auth/require-live-credential';
import { writeTokenRecord } from '../../access/storage/list-token-records';
import { listGrantedHosts } from './list-granted-hosts';
import { readSecret } from './read-secret';
import { resolveSecretTables } from './resolve-secret-tables';
import { removeSecret, upsertSecret } from './upsert-secret';

test('#upsertSecret refuses a caller whose token row is gone, and writes no secret', async () => {
  const ctx = await createTestDatabase();
  const storage = await resolveSecretTables(ctx.db);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const upserting = upsertSecret(
    ctx.db,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    (trx) => requireLiveCredential(storage.readLegacyQueries(trx), caller, Date.now()),
  );

  await expect(upserting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toBeUndefined();
});

test('#upsertSecret reads the caller first in the transaction that writes the secret', async () => {
  const ctx = await createTestDatabase();
  const storage = await resolveSecretTables(ctx.db);

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await upsertSecret(
    ctx.db,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    (trx) => requireLiveCredential(storage.readLegacyQueries(trx), caller, Date.now()),
  );

  expect(log.readWriteTransaction('secrets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('it drops every grant of a rebound secret in one commit', async () => {
  const ctx = await createTestDatabase();

  await createImp(ctx.db, buildMockNewImp({ name: 'dev', slot: 1, ip: '10.0.0.2' }));

  const moving = await createImp(
    ctx.db,
    buildMockNewImp({ name: 'moving', slot: 2, ip: '10.0.0.3' }),
  );

  await seedSecret(ctx, {
    name: 'api',
    kind: 'static',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
    valueFile: 'api.a1',
  });

  await seedGrant(ctx, 'dev', 'api');
  await seedGrant(ctx, 'moving', 'api');
  await updateImpMove(ctx.db, moving.id, 'sending');

  const log = buildStatementLog(ctx.db);

  const outcome = await upsertSecret(
    ctx.db,
    {
      name: 'api',
      kind: 'static',
      rules: [buildMockBrokerRule({ host: 'other.example.com' })],
      valueFile: 'api.a2',
    },
    true,
  );

  const written = log.readWriteTransaction('secrets');

  const left = await listGrantedHosts(ctx.db, null);

  expect(outcome).toMatchObject({ kind: 'saved', droppedGrants: 2 });
  expect(left).toStrictEqual([]);

  expect(written.filter((statement) => statement.startsWith('delete from "grants"'))).toHaveLength(
    2,
  );

  expect(written.at(-1)).toBe('commit');
});

test('#removeSecret refuses a caller whose token row is gone, and removes nothing', async () => {
  const ctx = await createTestDatabase();
  const storage = await resolveSecretTables(ctx.db);

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = removeSecret(ctx.db, 'gh', (trx) =>
    requireLiveCredential(storage.readLegacyQueries(trx), caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toMatchObject({ name: 'gh' });
});

test('#removeSecret reads the caller first in the transaction that removes the secret', async () => {
  const ctx = await createTestDatabase();
  const storage = await resolveSecretTables(ctx.db);

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await removeSecret(ctx.db, 'gh', (trx) =>
    requireLiveCredential(storage.readLegacyQueries(trx), caller, Date.now()),
  );

  expect(log.readWriteTransaction('secrets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});
