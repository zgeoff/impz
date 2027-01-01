import { expect, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { buildRefused } from '../../../core/tables/refused';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedGrant } from '../../../test-utils/services/seed-grant';
import { listGrantedHosts } from './list-granted-hosts';
import { readSecret } from './read-secret';
import { removeSecret, upsertSecret } from './upsert-secret';

async function setupTest() {
  const database = await createTestDatabase();
  const storage = await openStandaloneSecretTables(database.db);

  return { ...database, storage };
}

test('#upsertSecret writes no secret when its check refuses', async () => {
  const ctx = await setupTest();

  const outcome = await upsertSecret(
    ctx.storage,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    () => Promise.resolve(buildRefused('UNAUTHORIZED', 'the token is gone')),
  );

  const stored = await readSecret(ctx.storage, 'gh');

  expect(outcome).toStrictEqual(buildRefused('UNAUTHORIZED', 'the token is gone'));
  expect(stored).toBeUndefined();
});

test('#upsertSecret runs its check first in the transaction', async () => {
  const ctx = await setupTest();

  const log = buildStatementLog(ctx.db);
  const before: (string | undefined)[] = [];

  await upsertSecret(
    ctx.storage,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    () => {
      before.push(log.statements.at(-1));

      return Promise.resolve(null);
    },
  );

  expect(before).toStrictEqual(['begin']);
});

test('it drops every grant of a rebound secret in one commit', async () => {
  const ctx = await setupTest();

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
    ctx.storage,
    {
      name: 'api',
      kind: 'static',
      rules: [buildMockBrokerRule({ host: 'other.example.com' })],
      valueFile: 'api.a2',
    },
    true,
  );

  const written = log.readWriteTransaction('secrets');

  const left = await listGrantedHosts(ctx.storage, null);

  expect(outcome).toMatchObject({ kind: 'saved', droppedGrants: 2 });
  expect(left).toStrictEqual([]);

  expect(written.filter((statement) => statement.startsWith('delete from "grants"'))).toHaveLength(
    2,
  );

  expect(written.at(-1)).toBe('commit');
});

test('#removeSecret removes nothing when its check refuses', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const removed = await removeSecret(ctx.storage, 'gh', () =>
    Promise.resolve(buildRefused('UNAUTHORIZED', 'the token is gone')),
  );

  const stored = await readSecret(ctx.storage, 'gh');

  expect(removed).toStrictEqual(buildRefused('UNAUTHORIZED', 'the token is gone'));
  expect(stored).toMatchObject({ name: 'gh' });
});

test('#removeSecret runs its check first in the transaction', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const log = buildStatementLog(ctx.db);
  const before: (string | undefined)[] = [];

  await removeSecret(ctx.storage, 'gh', () => {
    before.push(log.statements.at(-1));

    return Promise.resolve(null);
  });

  expect(before).toStrictEqual(['begin']);
});
