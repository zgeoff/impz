import { expect, test } from 'bun:test';
import { parseSignature } from './parse-signature';

test('#parseSignature reads the bytes of the labelled member', () => {
  expect([...(parseSignature('imp=:AQID:', 'imp') ?? [])]).toStrictEqual([1, 2, 3]);
});

test.each([
  { row: 'another label', header: 'other=:AQID:' },
  { row: 'two members', header: 'imp=:AQID:, imp=:AQID:' },
  { row: 'a value that is not a byte sequence', header: 'imp=AQID' },
])('#parseSignature reads $row as no signature', (row) => {
  expect(parseSignature(row.header, 'imp')).toBeNull();
});
