import { expect, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { requireOperations } from './require-operations';

test('it returns the operation calls of a client that has them', () => {
  const client = createImpClient({ url: 'http://localhost:1' });

  expect(requireOperations(client)).toBe(client.operations);
});

test('it refuses a client from a build without operations', () => {
  const client = { imps: {} };

  expect(() => requireOperations(client)).toThrow(
    expect.objectContaining({
      code: 'MISSING_FEATURE',
      message: 'This impz build does not support operations.',
    }),
  );
});
