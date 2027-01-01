import { expect, test } from 'bun:test';
import * as z from 'zod';
import { buildChangedSchema } from '../schemas/build-changed-schema';
import { buildMockRemoval } from './build-mock-removal';

test('it builds the answer of a removal that is done', () => {
  const removal: unknown = buildMockRemoval();
  const parsed: unknown = buildChangedSchema(z.null()).safeParse(removal).data;

  expect(removal).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: null,
    error: null,
  });

  expect(parsed).toStrictEqual(removal);
});

test('it applies overrides on top of the defaults', () => {
  const removal = buildMockRemoval({ operationID: 'op-1', state: 'running' });

  expect([removal.operationID, removal.state]).toStrictEqual(['op-1', 'running']);
});
