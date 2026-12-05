import { expect, test } from 'bun:test';
import { toPrincipal } from '../platform/principal/to-principal';
import { buildMockCaller } from '../test-utils/identity/build-mock-caller';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { readImpAllowed } from './read-imp-allowed';

function setupTest() {
  // exec on every imp, and manage on dev-a alone: no single caller scope says both
  const principal = {
    ...toPrincipal(buildMockCaller(), 'host-1'),
    grants: [
      { scope: 'exec' as const, on: 'all' as const },
      { scope: 'manage' as const, on: { names: ['dev-a'] } },
    ],
  };

  const records = [buildMockImpRecord({ name: 'dev-a' }), buildMockImpRecord({ name: 'prod' })];

  return {
    readAllowed: (name: string) =>
      readImpAllowed(
        {
          readImpRecord: (wanted) =>
            Promise.resolve(records.find((record) => record.name === wanted)),
        },
        { principal, name, scope: 'manage', now: 1_000_000 },
      ),
  };
}

test('#readImpAllowed allows the imp that the grant at the scope reaches', async () => {
  const ctx = setupTest();

  const isAllowed = await ctx.readAllowed('dev-a');

  expect(isAllowed).toBeTrue();
});

test('#readImpAllowed refuses an imp that only a grant below the scope reaches', async () => {
  const ctx = setupTest();

  const isAllowed = await ctx.readAllowed('prod');

  expect(isAllowed).toBeFalse();
});
