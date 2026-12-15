import { expect, test } from 'bun:test';
import { pickReceivedRootRefusal } from './pick-received-root-refusal';

test.each([
  [
    'one regular rootfs.ext4 of the disk length',
    [{ name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 }],
  ],
  [
    'the image config that an imp disk keeps beside it',
    [
      { name: 'config.json', kind: 'file', sizeBytes: 300 },
      { name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 },
    ],
  ],
] as const)('it passes %s', (_label, entries) => {
  expect(pickReceivedRootRefusal(entries, 4096)).toBeNull();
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
  [
    'a third entry beside the config',
    [
      { name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 },
      { name: 'config.json', kind: 'file', sizeBytes: 300 },
      { name: 'extra', kind: 'file', sizeBytes: 1 },
    ],
    /holds \[rootfs.ext4, config.json, extra\]/v,
  ],
  ['an empty root', [], /holds \[\]/v],
  ['a config alone', [{ name: 'config.json', kind: 'file', sizeBytes: 300 }], /config.json\]/v],
  ['another name', [{ name: 'disk.ext4', kind: 'file', sizeBytes: 4096 }], /disk.ext4/v],
  [
    'a symlinked rootfs.ext4',
    [{ name: 'rootfs.ext4', kind: 'symlink', sizeBytes: 11 }],
    /rootfs.ext4 is a symlink/v,
  ],
  ['a directory', [{ name: 'rootfs.ext4', kind: 'directory', sizeBytes: 3 }], /is a directory/v],
  [
    'a wrong length',
    [{ name: 'rootfs.ext4', kind: 'file', sizeBytes: 8192 }],
    /8192 bytes long, where the move's disk is 4096/v,
  ],
  [
    'a symlinked config',
    [
      { name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 },
      { name: 'config.json', kind: 'symlink', sizeBytes: 11 },
    ],
    /config.json is a symlink/v,
  ],
  [
    'a config past 1 MiB',
    [
      { name: 'rootfs.ext4', kind: 'file', sizeBytes: 4096 },
      { name: 'config.json', kind: 'file', sizeBytes: 1024 * 1024 + 1 },
    ],
    /config.json is a file of 1048577 bytes/v,
  ],
] as const)('it refuses %s', (_label, entries, refusal) => {
  expect(pickReceivedRootRefusal(entries, 4096)).toMatch(refusal);
});
