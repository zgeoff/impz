import { expect, test } from 'bun:test';
import { parsePeerOrigin } from './parse-peer-origin';

function setupTest() {
  return { isPeerAddress: (address: string) => address === '100.64.0.7' };
}

test('it returns the origin of a literal address that a move may dial', () => {
  const ctx = setupTest();

  expect(parsePeerOrigin('http://100.64.0.7:7070', ctx.isPeerAddress)).toBe(
    'http://100.64.0.7:7070',
  );
});

test.each([
  ['credentials', 'http://user:secret@100.64.0.7:7070'],
  ['a path', 'http://100.64.0.7:7070/move'],
  ['a query', 'http://100.64.0.7:7070/?a=1'],
  ['no http scheme', 'ftp://100.64.0.7:7070'],
])('it refuses a URL with %s, and repeats no part of it', (_reason, url) => {
  const ctx = setupTest();

  expect(parsePeerOrigin(url, ctx.isPeerAddress)).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: 'a host URL is an http or https address with no credentials, path, query or fragment',
  });
});

test.each([
  ['a name', 'http://peer.example:7070'],
  ['an address that no move may dial', 'http://192.0.2.9:7070'],
])('it refuses a URL with %s', (_reason, url) => {
  const ctx = setupTest();

  expect(parsePeerOrigin(url, ctx.isPeerAddress)).toStrictEqual({
    kind: 'refused',
    code: 'BAD_REQUEST',
    message: `${url}: a move goes only to a literal tailnet address`,
  });
});
