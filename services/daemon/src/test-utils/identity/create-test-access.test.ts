import { expect, test } from 'bun:test';
import { buildMockImpRecord } from '../imps/build-mock-imp-record';
import { createTestDatabase } from '../platform/create-test-database';
import { buildMockPrincipal } from './build-mock-principal';
import { createTestAccess } from './create-test-access';

test('it refuses a call on an imp that no grant could reach', async () => {
  const database = await createTestDatabase();

  const access = createTestAccess({ db: database.db });

  const checked = access.requireCall({
    procedure: 'imps.get',
    onClaimedImp: 'answers',
    meta: { access: { on: 'imp', scope: 'read', fields: ['name'] } },
    input: { name: 'prod' },
    principal: buildMockPrincipal({ grants: [{ scope: 'read', on: { names: ['dev-*'] } }] }),
    nowMs: 0,
  });

  await expect(checked).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('it takes the reads that a test passes in', async () => {
  const database = await createTestDatabase();

  const imp = buildMockImpRecord({ name: 'dev-a' });
  const access = createTestAccess({ db: database.db, readImp: () => Promise.resolve(imp) });

  const resolved = await access.requireCall({
    procedure: 'imps.get',
    onClaimedImp: 'answers',
    meta: { access: { on: 'imp', scope: 'read', fields: ['name'] } },
    input: { name: 'dev-a' },
    principal: buildMockPrincipal(),
    nowMs: 0,
  });

  expect(resolved).toStrictEqual({ name: imp });
});
