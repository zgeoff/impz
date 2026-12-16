import { expect, test } from 'bun:test';
import { parseContentDigest } from './parse-content-digest';

test('#parseContentDigest reads each algorithm of the field', () => {
  const digests = parseContentDigest('sha-256=:AQID:, sha-512=:BAUG:');

  expect([...(digests?.entries() ?? [])].map(([name, bytes]) => [name, [...bytes]])).toStrictEqual([
    ['sha-256', [1, 2, 3]],
    ['sha-512', [4, 5, 6]],
  ]);
});

test.each([
  { row: 'a member that is not a byte sequence', header: 'sha-256=abc' },
  { row: 'an algorithm named twice', header: 'sha-256=:AQID:, sha-256=:AQID:' },
  { row: 'text after the byte sequence', header: 'sha-256=:AQID:x' },
  { row: 'an empty field', header: '' },
])('#parseContentDigest reads $row as no field', (row) => {
  expect(parseContentDigest(row.header)).toBeNull();
});
