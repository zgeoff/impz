import { expect, test } from 'bun:test';
import { toImpAttributes } from './to-imp-attributes';

test('it keeps an imp id, name, project, owner and labels', () => {
  const owner = { iss: 'host:h1', sub: 'token:tok-1' };

  expect(
    toImpAttributes({ id: 'imp-1', name: 'api', project: 'shop', owner, labels: { tier: 'web' } }),
  ).toStrictEqual({ id: 'imp-1', name: 'api', project: 'shop', owner, labels: { tier: 'web' } });
});

test('it keeps no owner and no project as null', () => {
  expect(
    toImpAttributes({ id: 'imp-1', name: 'api', project: null, owner: null, labels: {} }),
  ).toStrictEqual({ id: 'imp-1', name: 'api', project: null, owner: null, labels: {} });
});
