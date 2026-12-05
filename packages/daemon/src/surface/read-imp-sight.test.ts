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

test('#readImpSight shows a name whose every imp the principal may see', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([{ name: 'dev-a' }]);

  expect(canSee('dev-a')).toBeTrue();
});

test('#readImpSight hides a name that a project imp the principal may not see shares', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([{ name: 'dev-a' }, { name: 'dev-a', project: 'shop' }]);

  expect(canSee('dev-a')).toBeFalse();
});

test('#readImpSight hides a name that matches no grant', async () => {
  const ctx = setupTest();

  const canSee = await ctx.readSight([{ name: 'prod' }]);

  expect(canSee('prod')).toBeFalse();
});
