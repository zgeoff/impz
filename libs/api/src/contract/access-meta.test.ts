import { expect, test } from 'bun:test';
import { oc } from '@orpc/contract';
import { accessMeta } from './access-meta';

test('it puts the access rule at the top level of the procedure meta', () => {
  const procedure = oc.meta(accessMeta({ access: { scope: 'read', on: 'any' } }));

  expect(procedure['~orpc'].meta).toStrictEqual({ access: { scope: 'read', on: 'any' } });
});

test('it replaces the access rule an earlier call set', () => {
  const procedure = oc
    .meta(accessMeta({ access: { scope: 'read', on: 'any' } }))
    .meta(accessMeta({ access: { scope: 'manage', on: 'host' } }));

  expect(procedure['~orpc'].meta).toStrictEqual({ access: { scope: 'manage', on: 'host' } });
});
