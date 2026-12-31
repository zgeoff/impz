import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../core/tables/types';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { createTestExposureStore } from './test-utils/create-test-exposure-store';
import { seedImpExposure } from './test-utils/seed-imp-exposure';

async function setupTest() {
  const database = await createTestDatabase();
  const exposures = await createTestExposureStore(database.db);

  return {
    ...database,
    ...exposures,
    createImp: async (name: string) => {
      const imp = await seedProjectImp(database, { name });

      return toTagged<ImpID>(imp.id);
    },
  };
}

test('it reads the exposure of each public imp, and leaves the others out', async () => {
  const ctx = await setupTest();
  const web = await ctx.createImp('web');
  const docs = await ctx.createImp('docs');
  const dev = await ctx.createImp('dev');

  await seedImpExposure(ctx.db, web, { auth: 'none', user: null, hash: null });
  await seedImpExposure(ctx.db, docs, { auth: 'basic', user: 'ann', hash: 'docs-hash' });

  const exposures = await ctx.store.readExposures([web, docs, dev]);

  expect(exposures).toStrictEqual(
    new Map([
      [web, { auth: 'none', user: null, hash: null }],
      [docs, { auth: 'basic', user: 'ann', hash: 'docs-hash' }],
    ]),
  );
});

test('it replaces the exposure of an imp that is public already', async () => {
  const ctx = await setupTest();
  const web = await ctx.createImp('web');

  await seedImpExposure(ctx.db, web, { auth: 'basic', user: 'ann', hash: 'old-hash' });
  await seedImpExposure(ctx.db, web, { auth: 'token', user: null, hash: 'new-hash' });

  const exposure = await ctx.store.readExposure(web);

  expect(exposure).toStrictEqual({ auth: 'token', user: null, hash: 'new-hash' });
});

test.each([
  ['asks for a credential in no way impd knows', `auth = 'passkey'`],
  ['asks for a token and holds no hash', 'hash = NULL'],
  ['asks for nothing and holds a hash', `auth = 'none'`],
  ['asks for a token of a user', `user = 'ann'`],
  ['asks for a password of no user', `auth = 'basic'`],
])('it reads an imp whose row %s as private', async (_title, damage) => {
  const ctx = await setupTest();
  const web = await ctx.createImp('web');

  await seedImpExposure(ctx.db, web, { auth: 'token', user: null, hash: 'web-hash' });

  // the table refuses such a row while its checks run
  await runSql(ctx.db, 'PRAGMA ignore_check_constraints = ON');
  await runSql(ctx.db, `UPDATE exposures SET ${damage}`);

  const exposure = await ctx.store.readExposure(web);

  expect(exposure).toBeNull();
});

test('it lets an imp move only while it is private', async () => {
  const ctx = await setupTest();
  const web = await ctx.createImp('web');
  const dev = await ctx.createImp('dev');

  await seedImpExposure(ctx.db, web, { auth: 'none', user: null, hash: null });

  const mayMove = await ctx.transactions.transact((trx) =>
    Promise.all([ctx.store.mayMove(web, trx), ctx.store.mayMove(dev, trx)]),
  );

  expect(mayMove).toStrictEqual([false, true]);
});

test.each([
  ['twin', 'A fork starts private.'],
  ['kept', 'A restored imp starts private.'],
] as const)('it says that a %s copy of a public imp starts private', async (path, why) => {
  const ctx = await setupTest();
  const web = await ctx.createImp('web');
  const dev = await ctx.createImp('dev');

  await seedImpExposure(ctx.db, web, { auth: 'none', user: null, hash: null });

  const left = [await ctx.store.readLeft(path, web), await ctx.store.readLeft(path, dev)];

  expect(left).toStrictEqual([[{ what: 'exposure', why }], []]);
});
