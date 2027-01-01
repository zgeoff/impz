import { expect, test } from 'bun:test';
import { buildMockLoggedImp } from './build-mock-logged-imp';

test('it builds an imp that shows, and that has no view to read', () => {
  const imp = buildMockLoggedImp();

  expect(imp.isHidden).toBe(false);
  expect(() => imp.readFull()).toThrow();
  expect(() => imp.showThen(0)).toThrow();
});

test('it takes an override', () => {
  expect(buildMockLoggedImp({ project: 'shop' }).project).toBe('shop');
});
