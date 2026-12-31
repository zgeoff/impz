import { expect, test } from 'bun:test';
import { requireTakenParts } from './require-taken-parts';

test.each([
  ['a move-disk stream on a fetch that takes one', 'move-disk', ['zfs-stream'], true],
  ['a move-disk file on a fetch that takes no stream', 'move-disk', ['disk'], false],
  ['a sleep on a fetch that takes a stream', 'sleep', ['vmstate', 'mem'], true],
  ['a system drive on a fetch that takes a stream', 'system-drive', ['disk'], true],
] as const)('it takes %s', (_label, kind, parts, isStreamTaken) => {
  expect(() => {
    requireTakenParts('md-1', kind, parts, isStreamTaken);
  }).not.toThrow();
});

test.each([
  {
    label: 'a stream on a fetch that takes none',
    kind: 'move-disk',
    parts: ['zfs-stream'],
    isStreamTaken: false,
    refusal: /which this fetch does not take/v,
  },
  {
    label: 'a disk file on a fetch that takes a stream',
    kind: 'move-disk',
    parts: ['disk'],
    isStreamTaken: true,
    refusal: /where this fetch takes a zfs-stream/v,
  },
  {
    label: 'a stream of another kind',
    kind: 'checkpoint',
    parts: ['zfs-stream'],
    isStreamTaken: true,
    refusal: /only a move-disk/v,
  },
  {
    label: 'a stream beside a disk',
    kind: 'move-disk',
    parts: ['disk', 'zfs-stream'],
    isStreamTaken: true,
    refusal: /only a move-disk/v,
  },
] as const)('it refuses $label', (row) => {
  expect(() => {
    requireTakenParts('md-1', row.kind, row.parts, row.isStreamTaken);
  }).toThrow(row.refusal);
});
