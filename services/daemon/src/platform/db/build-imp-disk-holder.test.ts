import { expect, test } from 'bun:test';
import { buildImpDiskHolder } from './build-imp-disk-holder';

test('it builds a holder apart from the imp’s own', () => {
  expect(buildImpDiskHolder('imp-a')).toBe('imp:imp-a:disk');
});
