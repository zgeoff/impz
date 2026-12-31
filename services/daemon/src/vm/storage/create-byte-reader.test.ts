import { expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { createByteReader } from './create-byte-reader';

test('it reads the lengths asked for, whatever chunks the bytes come in', async () => {
  const reader = createByteReader(
    Readable.from([Buffer.from('ab'), Buffer.from('cdefg'), Buffer.from('h')]),
  );

  const read = [await reader.read(3), await reader.read(1), await reader.read(4)];

  expect(read.map((bytes) => Buffer.from(bytes).toString())).toStrictEqual(['abc', 'd', 'efgh']);
});

test('it reads what is left at the end, and nothing after that', async () => {
  const reader = createByteReader(Readable.from([Buffer.from('ab')]));
  const read = [await reader.read(5), await reader.read(5)];

  expect(read.map((bytes) => bytes.byteLength)).toStrictEqual([2, 0]);
});
