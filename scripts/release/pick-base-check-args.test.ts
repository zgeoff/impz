import { expect, test } from 'bun:test';
import { pickBaseCheckArgs } from './pick-base-check-args';

test.each([
  ['x86_64', true, ['ghcr.io/example/imp-base:1.2.3-x86_64', 'x86_64']],
  ['arm64', true, ['ghcr.io/example/imp-base:1.2.3-arm64', 'arm64']],
  ['x86_64', false, ['ghcr.io/example/imp-base:1.2.3-x86_64']],
] as const)(
  '#pickBaseCheckArgs gives the check of a %s image of a tree with arm64 %p its arguments',
  (arch, hasArm64Tree, expected) => {
    expect(
      pickBaseCheckArgs(`ghcr.io/example/imp-base:1.2.3-${arch}`, arch, hasArm64Tree),
    ).toStrictEqual([...expected]);
  },
);
