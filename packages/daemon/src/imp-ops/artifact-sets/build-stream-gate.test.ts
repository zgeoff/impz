import { expect, test } from 'bun:test';
import { HELD_STREAM_BYTES, buildStreamGate } from './build-stream-gate';

test('it passes all but the last mebibyte of a stream before its end, and the rest once it matches', () => {
  const stream = Buffer.alloc(3 * 1024 * 1024, 7);

  const gate = buildStreamGate({
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${new Bun.CryptoHasher('sha256').update(stream).digest('hex')}`,
    sizeBytes: stream.byteLength,
  });

  const before = [
    ...gate.push(stream.subarray(0, 1024 * 1024)),
    ...gate.push(stream.subarray(1024 * 1024, 2 * 1024 * 1024 + 5)),
    ...gate.push(stream.subarray(2 * 1024 * 1024 + 5)),
  ];

  const after = gate.finish();

  expect({
    passedBeforeEnd: before.reduce((sum, chunk) => sum + chunk.byteLength, 0),
    passedAtEnd: after.reduce((sum, chunk) => sum + chunk.byteLength, 0),
    isWhole: Buffer.concat([...before, ...after]).equals(stream),
  }).toStrictEqual({
    passedBeforeEnd: 3 * 1024 * 1024 - HELD_STREAM_BYTES,
    passedAtEnd: HELD_STREAM_BYTES,
    isWhole: true,
  });
});

test('it holds a stream shorter than a mebibyte whole until it matches', () => {
  const stream = Buffer.from('a small stream');

  const gate = buildStreamGate({
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${new Bun.CryptoHasher('sha256').update(stream).digest('hex')}`,
    sizeBytes: stream.byteLength,
  });

  expect(gate.push(stream)).toStrictEqual([]);
});

test.each([
  ['a wrong digest', 'the stream', 'the other stream', /does not match its digest/v],
  ['a short stream', 'the stream', 'the str', /ended at 7 of its 10 bytes/v],
])('it refuses %s at its end', (_label, described, sent, message) => {
  const gate = buildStreamGate({
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${new Bun.CryptoHasher('sha256').update(described).digest('hex')}`,
    sizeBytes: Buffer.byteLength(described),
  });

  gate.push(Buffer.from(sent).subarray(0, Buffer.byteLength(described)));

  expect(() => gate.finish()).toThrow(message);
});

test('it refuses a byte past the length that the descriptor gives', () => {
  const gate = buildStreamGate({
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${'0'.repeat(64)}`,
    sizeBytes: 4,
  });

  gate.push(Buffer.from('four'));

  expect(() => gate.push(Buffer.from('!'))).toThrow(/runs past its length of 4 bytes/v);
});
