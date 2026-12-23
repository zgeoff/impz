import { expect, test } from 'bun:test';
import { createOutputRing } from './create-output-ring';

test('it reads from any offset it holds', () => {
  const ring = createOutputRing(8);

  ring.write(Buffer.from('abcdef'));

  expect(Buffer.from(ring.readFrom(4)).toString()).toBe('ef');
});

test.each([
  { keptOffset: 12, start: 4, text: 'efghijkl' },
  { keptOffset: 2, start: 2, text: 'cdefghijkl' },
])('it trims to its limit, and keeps everything from offset $keptOffset on', (row) => {
  const ring = createOutputRing(8);

  ring.write(Buffer.from('abcdefghijkl'));
  ring.trim(row.keptOffset);

  const held = Buffer.from(ring.readFrom(ring.start())).toString();

  expect({ start: ring.start(), end: ring.end(), held }).toStrictEqual({
    start: row.start,
    end: 12,
    held: row.text,
  });
});
