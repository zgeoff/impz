import { expect, test } from 'bun:test';
import { buildMockWarmMove } from '../../test-utils/imp-ops/build-mock-warm-move';
import { pickSetMoveFormat } from './pick-set-move-format';

test('it picks the stream on a host that receives streams when the sender offers one', () => {
  const picked = pickSetMoveFormat(true, {
    bytes: 4096,
    formats: ['disk', 'zfs-stream'],
    streamBytes: 70_000_000,
  });

  expect(picked).toStrictEqual({
    format: 'zfs-stream',
    bytes: 70_000_000,
    streamBytes: 70_000_000,
  });
});

test('it counts the memory of a warm move beside the stream bound, by whole blocks', () => {
  const picked = pickSetMoveFormat(true, {
    bytes: 4096 + 8192 + 4096,
    formats: ['disk', 'zfs-stream'],
    streamBytes: 70_000_000,
    warm: {
      move: buildMockWarmMove(),
      vmstateBytes: 100,
      memBytes: 1_048_576,
      memDataBytes: 5000,
      systemDrive: { sha256: 'a'.repeat(64), bytes: 4096 },
    },
  });

  expect(picked).toStrictEqual({
    format: 'zfs-stream',
    bytes: 70_000_000 + 2 * 1024 * 1024,
    streamBytes: 70_000_000,
  });
});

test.each([
  ['a host that receives no streams, offered both', false, ['disk', 'zfs-stream']],
  ['a host that receives streams, offered a disk alone', true, ['disk']],
] as const)('it picks the disk file on %s', (_label, isStreamReceivable, formats) => {
  const picked = pickSetMoveFormat(isStreamReceivable, {
    bytes: 4096,
    formats: [...formats],
    streamBytes: 70_000_000,
  });

  expect(picked).toStrictEqual({ format: 'disk', bytes: 4096, streamBytes: null });
});

test('it picks nothing on a host that receives no streams, offered a stream alone', () => {
  const picked = pickSetMoveFormat(false, {
    bytes: 4096,
    formats: ['zfs-stream'],
    streamBytes: 70_000_000,
  });

  expect(picked).toBeNull();
});
