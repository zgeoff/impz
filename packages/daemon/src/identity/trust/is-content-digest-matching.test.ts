import { expect, test } from 'bun:test';
import { buildContentDigest } from './build-content-digest';
import { isContentDigestMatching } from './is-content-digest-matching';

test('#buildContentDigest gives the SHA-256 of a body as RFC 9530 spells it', () => {
  expect(buildContentDigest(new TextEncoder().encode('hello'))).toBe(
    'sha-256=:LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=:',
  );
});

test('#isContentDigestMatching accepts the digest of the same bytes', () => {
  const body = new TextEncoder().encode('hello');

  expect(isContentDigestMatching(buildContentDigest(body), body)).toBe(true);
});

test.each([
  {
    row: 'a changed byte',
    header: buildContentDigest(new TextEncoder().encode('hello')),
    body: 'hellp',
  },
  { row: 'no field', header: null, body: 'hello' },
  { row: 'a field of another algorithm only', header: 'sha-512=:AQID:', body: 'hello' },
  { row: 'a field that is not a byte sequence', header: 'sha-256=abc', body: 'hello' },
])('#isContentDigestMatching refuses $row', (row) => {
  expect(isContentDigestMatching(row.header, new TextEncoder().encode(row.body))).toBe(false);
});
