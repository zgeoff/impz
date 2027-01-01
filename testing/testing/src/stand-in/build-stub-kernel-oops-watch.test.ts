import { expect, test } from 'bun:test';
import { buildStubKernelOopsWatch } from './build-stub-kernel-oops-watch';

test('it reads a kernel with no oops, apart from what a test overrides', () => {
  const watch = buildStubKernelOopsWatch({ readCurrentBootId: () => 'host-1' });

  expect([
    watch.readFlag(),
    watch.isOopsed(),
    watch.readOopsSeenAt(),
    watch.readCurrentBootId(),
    watch.readOopsOwners(() => []),
  ]).toStrictEqual(['clear', false, null, 'host-1', null]);
});
