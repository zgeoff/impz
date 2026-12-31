import { expect, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { createImp } from '../../../platform/db/list-imps';
import { buildCredentialGoneError } from '../../../platform/errors/build-credential-gone-error';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedGrant } from '../../../test-utils/secrets/seed-grant';
import { listGrantedHosts } from './list-granted-hosts';
import { readSecret } from './read-secret';
import { removeSecret, upsertSecret } from './upsert-secret';

test('#upsertSecret writes no secret when its check fails', async () => {
  const ctx = await createTestDatabase();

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
    () => Promise.reject(buildCredentialGoneError()),
  );

  await expect(upserting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toBeUndefined();
});

test('#upsertSecret runs its check first in the transaction', async () => {
  const ctx = await createTestDatabase();

  const log = buildStatementLog(ctx.db);
  const before: (string | undefined)[] = [];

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
    () => {
      before.push(log.statements.at(-1));

      return Promise.resolve();
    },
  );

  expect(before).toStrictEqual(['begin']);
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

test('#removeSecret removes nothing when its check fails', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const removing = removeSecret(ctx.db, 'gh', () => Promise.reject(buildCredentialGoneError()));

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toMatchObject({ name: 'gh' });
});

test('#removeSecret runs its check first in the transaction', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const log = buildStatementLog(ctx.db);
  const before: (string | undefined)[] = [];

  await removeSecret(ctx.db, 'gh', () => {
    before.push(log.statements.at(-1));

    return Promise.resolve();
  });

  expect(before).toStrictEqual(['begin']);
});
