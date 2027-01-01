import { expect, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import type { ImpID } from '../../../core/tables/types';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { createTestSecretCore } from '../../../test-utils/services/create-test-secret-core';
import { seedGrant } from '../../../test-utils/services/seed-grant';
import { listGrantedRules } from '../storage/list-granted-rules';
import { dropGrants } from './drop-grants';

async function setupTest() {
  const database = await createTestDatabase();
  const core = await createTestSecretCore(database.db);

  const rule = { header: 'authorization', scheme: 'bearer' } as const;

  await seedSecret(database, {
    name: 'gh',
    kind: 'static',
    rules: [{ ...rule, host: 'gh.example.com' }],
    valueFile: 'gh.a1',
  });

  await seedSecret(database, {
    name: 'npm',
    kind: 'static',
    rules: [{ ...rule, host: 'npm.example.com' }],
    valueFile: 'npm.a1',
  });

  const addImp = async (name: string, slot: number): Promise<ImpID> => {
    const imp = await createImp(
      database.db,
      buildMockNewImp({ name, slot, ip: `10.0.0.${slot + 1}` }),
    );

    await seedGrant(database, name, 'gh');
    await seedGrant(database, name, 'npm');

    return toTagged<ImpID>(imp.id);
  };

  const listNames = async (id: ImpID): Promise<string[]> => {
    const rules = await listGrantedRules(core.secretTables, id);

    return rules.map((granted) => granted.secretName);
  };

  return { ...database, ...core, addImp, listNames };
}

test('it takes only the named secrets, and only from the named imps', async () => {
  const ctx = await setupTest();
  const dev = await ctx.addImp('dev', 0);
  const other = await ctx.addImp('other', 1);
  const dropped = await ctx.transact((trx) => dropGrants(ctx.secretTables, trx, [dev], ['gh']));

  const left = { dev: await ctx.listNames(dev), other: await ctx.listNames(other) };

  expect(dropped).toStrictEqual([{ impID: dev, secret: 'gh' }]);
  expect(left).toStrictEqual({ dev: ['npm'], other: ['gh', 'npm'] });
});

test('it takes every grant of an imp that a move has claimed when it names no secret', async () => {
  const ctx = await setupTest();
  const moving = await ctx.addImp('moving', 0);

  await updateImpMove(ctx.db, moving, 'sending');

  const dropped = await ctx.transact((trx) => dropGrants(ctx.secretTables, trx, [moving], null));
  const left = await ctx.listNames(moving);

  expect(dropped).toIncludeSameMembers([
    { impID: moving, secret: 'gh' },
    { impID: moving, secret: 'npm' },
  ]);

  expect(left).toStrictEqual([]);
});
