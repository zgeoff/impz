import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { readImpAllowed } from './read-imp-allowed';

// exec on every imp, and manage on dev-a alone: no single caller scope says both
test.each<{ title: string; name: string; expected: boolean }>([
  { title: 'the imp that the grant at the scope reaches', name: 'dev-a', expected: true },
  { title: 'an imp that only a grant below the scope reaches', name: 'prod', expected: false },
])('it answers $expected for $title', async (row) => {
  const principal = buildMockPrincipal({
    grants: [
      { scope: 'exec', on: 'all' },
      { scope: 'manage', on: { names: ['dev-a'] } },
    ],
  });

  const records = [buildMockImpRecord({ name: 'dev-a' }), buildMockImpRecord({ name: 'prod' })];

  const isAllowed = await readImpAllowed(
    {
      readImpRecord: (wanted) => Promise.resolve(records.find((record) => record.name === wanted)),
    },
    { principal, name: row.name, scope: 'manage', nowMs: 1_000_000 },
  );

  expect(isAllowed).toBe(row.expected);
});
