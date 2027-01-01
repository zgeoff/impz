import { expect, test } from 'bun:test';
import { buildSeeder } from '../../test-utils/build-seeder';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { resolveImpName } from './resolve-imp-name';

async function setupTest() {
  const deps = await createTestDatabase();

  return { ...deps, seed: buildSeeder(deps) };
}

test('it keeps a requested name as it is', async () => {
  const ctx = await setupTest();

  const name = await resolveImpName({ db: ctx.db, config: { https: null } }, 'dev', {
    project: null,
  });

  expect(name).toStrictEqual('dev');
});

test('it skips a generated name that is the label of the API host', async () => {
  const ctx = await setupTest();

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];
  const https = { domain: 'imp.example.com', apiHost: 'imp-aaaa.imp.example.com', httpsPort: 443 };

  const name = await resolveImpName(
    { db: ctx.db, config: { https } },
    undefined,
    { project: null },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toStrictEqual('imp-ssss');
});

test('it generates the name that the draw gives when no API host is set', async () => {
  const ctx = await setupTest();

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: null },
    () => 0,
  );

  expect(name).toStrictEqual('imp-aaaa');
});

test('it skips a generated name that another imp in the project holds', async () => {
  const ctx = await setupTest();

  await ctx.seed.imp({ name: 'imp-aaaa', project: 'shop' });

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: 'shop' },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toStrictEqual('imp-ssss');
});

test('it keeps a generated name that only an imp in another project holds', async () => {
  const ctx = await setupTest();

  await ctx.seed.imp({ name: 'imp-aaaa', project: 'blog' });

  const name = await resolveImpName(
    { db: ctx.db, config: { https: null } },
    undefined,
    { project: 'shop' },
    () => 0,
  );

  expect(name).toStrictEqual('imp-aaaa');
});

test('it skips a generated name that would serve a service at the label of the API host', async () => {
  const ctx = await setupTest();

  const draws = [0, 0, 0, 0, 0.5, 0.5, 0.5, 0.5];

  const https = {
    domain: 'imp.example.com',
    apiHost: 'web--imp-aaaa.imp.example.com',
    httpsPort: 443,
  };

  const name = await resolveImpName(
    { db: ctx.db, config: { https } },
    undefined,
    { project: null, servicePorts: { web: 3000 } },
    () => draws.shift() ?? 0.5,
  );

  expect(name).toStrictEqual('imp-ssss');
});
