import { expect, test } from 'bun:test';
import { leasesCopyPart } from './leases-copy-part';

test.each([
  ['twin', 'silent'],
  ['same', 'drop'],
  ['kept', 'silent'],
] as const)('it applies the lease rule to a %s copy', (path, rule) => {
  expect(leasesCopyPart.pick(path, 2)).toStrictEqual({ kind: rule, value: null });
});
