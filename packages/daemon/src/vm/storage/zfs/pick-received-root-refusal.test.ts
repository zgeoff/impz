import { expect, test } from 'bun:test';
import { pickReceivedRootRefusal } from './pick-received-root-refusal';

test('it passes one regular rootfs.ext4 of the disk length', () => {
  expect(
    pickReceivedRootRefusal([{ name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 }], 4096),
  ).toBeNull();
});

test.each([
  [
    'a second root entry',
    [
      { name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 },
      { name: 'extra', kind: 'file', sizeBytes: 1 },
    ],
    /holds \[rootfs.ext4, extra\]/v,
  ],
  ['an empty root', [], /holds \[\]/v],
  ['another name', [{ name: 'disk.ext4', kind: 'file', sizeBytes: 4096 }], /disk.ext4/v],
  [
    'a symlinked rootfs.ext4',
    [{ name: 'rootfs.ext4', kind: 'symlink', sizeBytes: 11 }],
    /is a symlink/v,
  ],
  ['a directory', [{ name: 'rootfs.ext4', kind: 'directory', sizeBytes: 3 }], /is a directory/v],
  [
    'a wrong length',
    [{ name: 'rootfs.ext4', kind: 'file', sizeBytes: 8192 }],
    /8192 bytes long, where the move's disk is 4096/v,
  ],
] as const)('it refuses %s', (_label, entries, refusal) => {
  expect(pickReceivedRootRefusal(entries, 4096)).toMatch(refusal);
});
