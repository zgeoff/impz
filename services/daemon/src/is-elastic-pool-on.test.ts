import { expect, test } from 'bun:test';
import { isElasticPoolOn } from './is-elastic-pool-on';

test.each([
  { IMP_ELASTIC_POOL_PAGES: 'off', IMP_HUGE_PAGES: 'off', expected: false },
  { IMP_ELASTIC_POOL_PAGES: 'off', IMP_HUGE_PAGES: '2M', expected: false },
  { IMP_ELASTIC_POOL_PAGES: 'on', IMP_HUGE_PAGES: '2M', expected: true },
] as const)(
  'it reads IMP_ELASTIC_POOL_PAGES $IMP_ELASTIC_POOL_PAGES with IMP_HUGE_PAGES $IMP_HUGE_PAGES as $expected',
  (row) => {
    expect(isElasticPoolOn(row)).toBe(row.expected);
  },
);

test('it refuses the pool for elastic imps on a host with huge pages off', () => {
  expect(() =>
    isElasticPoolOn({ IMP_ELASTIC_POOL_PAGES: 'on', IMP_HUGE_PAGES: 'off' }),
  ).toThrowWithMessage(Error, 'IMP_ELASTIC_POOL_PAGES=on needs IMP_HUGE_PAGES=2M');
});
