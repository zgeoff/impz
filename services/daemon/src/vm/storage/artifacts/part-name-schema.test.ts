import { expect, test } from 'bun:test';
import { PartNameSchema } from './part-name-schema';

test.each(['disk', 'vmstate', 'mem', 'zfs-stream', 'delta-0', 'delta-9', 'delta-4095'])(
  'it takes the part name %s',
  (name) => {
    expect(PartNameSchema.safeParse(name).success).toBeTrue();
  },
);

test.each([
  'delta-',
  'delta-01',
  'delta--1',
  'delta-1.5',
  'delta-4096',
  'delta-9999',
  'delta-10000',
  'rootfs',
  7,
])('it refuses the part name %p', (name) => {
  expect(PartNameSchema.safeParse(name).success).toBeFalse();
});
