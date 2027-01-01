import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import { isRefused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedUnparsableSecretRules } from '../../../test-utils/platform/seed-unparsable-secret-rules';
import { createTestSecretCore } from '../../../test-utils/services/create-test-secret-core';
import { readCopiedGrants } from './read-copied-grants';
import type { CopiedGrants } from './types';
import { writeCopiedGrants } from './write-copied-grants';

async function setupTest() {
  const database = await createTestDatabase();
  const core = await createTestSecretCore(database.db);
  const imp = await createImp(database.db, buildMockNewImp({ name: 'dev' }));

  await seedSecret(database, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm.a1' });

  await seedSecret(database, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp: { clientID: 'Iv1.fake' },
    valueFile: 'app.a1',
  });

  const writeCopied = (copied: CopiedGrants) =>
    core.transact(async (trx) => {
      const writable = await core.imps.writeImp(
        trx,
        { id: toTagged<ImpID>(imp.id), by: 'impd' },
        {},
      );

      return isRefused(writable)
        ? writable
        : writeCopiedGrants(core.secretTables, trx, writable, copied);
    });

  return {
    ...database,
    writeCopied,
    readCopied: () => readCopiedGrants(core.secretTables, imp.id),
  };
}

test('it writes the open and the filtered grants of the unscoped lists', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });

  const answer = await ctx.writeCopied({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
    scopedGrants: [],
  });

  const live = await ctx.readCopied();

  expect(answer).toMatchObject({ skipped: [] });

  expect(live).toStrictEqual({
    grants: ['npm'],
    filteredGrants: [{ secret: 'gh', filter: { methods: ['GET'] } }],
    scopedGrants: [],
  });
});

test('it leaves out only the grant of a secret that cannot be read', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.a1' });
  await seedUnparsableSecretRules(ctx, 'gh');

  const answer = await ctx.writeCopied({
    grants: ['gh', 'npm'],
    filteredGrants: [],
    scopedGrants: [],
  });

  const live = await ctx.readCopied();

  expect(answer).toMatchObject({ skipped: [{ secret: 'gh', reason: expect.any(String) }] });
  expect(live.grants).toStrictEqual(['npm']);
});

test('it refuses a github-app secret from the unscoped lists, which carry no scope', async () => {
  const ctx = await setupTest();

  const answer = await ctx.writeCopied({
    grants: ['app'],
    filteredGrants: [],
    scopedGrants: [],
  });

  const live = await ctx.readCopied();

  expect(answer).toStrictEqual({
    written: [],
    skipped: [{ secret: 'app', reason: expect.toInclude('its grant needs a scope') }],
  });

  expect(live.scopedGrants).toStrictEqual([]);
});

test('it writes a scoped grant with its scope and the repo IDs it had seen', async () => {
  const ctx = await setupTest();

  const grant = {
    secret: 'app',
    filter: null,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    clientId: 'Iv1.fake',
    permissions: null,
    repoPins: [{ name: 'octo-org/widgets', id: 1000 }],
  } as const;

  const answer = await ctx.writeCopied({ grants: [], filteredGrants: [], scopedGrants: [grant] });
  const live = await ctx.readCopied();

  expect(answer).toMatchObject({ skipped: [] });
  expect(live.scopedGrants).toStrictEqual([grant]);
});

test('it leaves out a scoped grant made under another binding of the secret', async () => {
  const ctx = await setupTest();

  const answer = await ctx.writeCopied({
    grants: [],
    filteredGrants: [],
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
        clientId: 'Iv1.other',
        permissions: null,
        repoPins: null,
      },
    ],
  });

  const live = await ctx.readCopied();

  expect(answer).toStrictEqual({
    written: [],
    skipped: [{ secret: 'app', reason: expect.toInclude('another client ID') }],
  });

  expect(live.scopedGrants).toStrictEqual([]);
});

test('it skips and reports a scoped grant whose scope it could not read, and adds no grant for it', async () => {
  const ctx = await setupTest();

  const answer = await ctx.writeCopied({
    grants: [],
    filteredGrants: [],
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: null,
        clientId: 'Iv1.fake',
        permissions: null,
        repoPins: null,
      },
    ],
  });

  const live = await ctx.readCopied();

  expect(answer).toStrictEqual({
    written: [],
    skipped: [{ secret: 'app', reason: expect.toInclude('does not know') }],
  });

  expect(live.scopedGrants).toStrictEqual([]);
});

test('it reports each grant that this host refuses, and goes on with the rest', async () => {
  const ctx = await setupTest();

  const answer = await ctx.writeCopied({
    grants: ['gone', 'npm'],
    filteredGrants: [],
    scopedGrants: [],
  });

  const live = await ctx.readCopied();

  expect(answer).toStrictEqual({
    written: [{ secret: 'npm', grant: { generation: expect.any(String), scope: null } }],
    skipped: [{ secret: 'gone', reason: 'secret gone not found' }],
  });

  expect(live.grants).toStrictEqual(['npm']);
});
