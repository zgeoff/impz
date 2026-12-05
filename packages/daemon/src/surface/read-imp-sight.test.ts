import { expect, test } from 'bun:test';
import { toPrincipal } from '../platform/principal/to-principal';
import { buildMockCaller } from '../test-utils/identity/build-mock-caller';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { readImpSight } from './read-imp-sight';

function setupTest() {
  return {
    readSight: (records: Parameters<typeof buildMockImpRecord>[0][]) =>
      readImpSight(
        { listImpRecords: () => Promise.resolve(records.map((each) => buildMockImpRecord(each))) },
        toPrincipal(buildMockCaller({ scope: 'read', imps: ['dev-*'] }), 'host-1'),
        1_000_000,
      ),
  };
}

test('#readImpSight shows an imp the principal may see', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([{ id: 'imp-1', name: 'dev-a' }]);

  expect(canSee('imp-1')).toBeTrue();
});

test('#readImpSight shows an imp that shares its name with a project imp the principal may not see', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([
    { id: 'imp-1', name: 'dev-a' },
    { id: 'imp-2', name: 'dev-a', project: 'shop' },
  ]);

  expect([canSee('imp-1'), canSee('imp-2')]).toStrictEqual([true, false]);
});

test('#readImpSight hides an imp that matches no grant', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([{ id: 'imp-1', name: 'prod' }]);

  expect(canSee('imp-1')).toBeFalse();
});

test('#readImpSight hides an ID that no imp has', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([]);

  expect(canSee('imp-9')).toBeFalse();
});
