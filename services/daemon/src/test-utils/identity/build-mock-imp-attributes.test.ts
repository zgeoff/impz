import { expect, test } from 'bun:test';
import { buildMockImpAttributes } from './build-mock-imp-attributes';

test('it builds an imp with no project, owner or labels', () => {
  expect(buildMockImpAttributes()).toStrictEqual({
    id: expect.toBeString(),
    name: 'imp-a',
    project: null,
    owner: null,
    labels: {},
  });
});

test('it takes an override', () => {
  expect(buildMockImpAttributes({ project: 'shop' }).project).toBe('shop');
});
