import { expect, test } from 'bun:test';
import { buildMockImpRoute } from './build-mock-imp-route';

test('it routes a tailnet visitor to the own port of the imp', () => {
  expect(buildMockImpRoute({ id: 'imp-1', label: 'web--shop' })).toStrictEqual({
    kind: 'imp',
    id: 'imp-1',
    label: 'web--shop',
    service: null,
    isStill: expect.any(Function),
    visitor: 'tailnet',
    dropsAuthorization: false,
    keepsForwardedHost: false,
  });
});

test.each([
  { project: 'shop', isStill: true },
  { project: null, isStill: false },
])('it says $isStill of an imp named web in project $project', (row) => {
  const route = buildMockImpRoute({ id: 'imp-1', label: 'web--shop' });

  expect(route.isStill({ id: 'imp-1', name: 'web', project: row.project })).toBe(row.isStill);
});

test('it keeps a field the caller sets', () => {
  const route = buildMockImpRoute({ id: 'imp-1', label: 'web', visitor: 'public' });

  expect(route.visitor).toBe('public');
});
