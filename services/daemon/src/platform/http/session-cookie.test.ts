import { expect, test } from 'bun:test';
import { readSessionCookies, stripSessionCookie } from './session-cookie';

test('#readSessionCookies reads every session among other cookies, in order', () => {
  expect(readSessionCookies('a=1; imp_session=x; b=2; imp_session=v1.2.a=b')).toStrictEqual([
    'x',
    'v1.2.a=b',
  ]);
});

test('#readSessionCookies reads the session under either name', () => {
  expect(readSessionCookies('__Host-imp_session=s; imp_session=p')).toStrictEqual(['s', 'p']);
});

test('#readSessionCookies reads none from a header without a session', () => {
  expect(readSessionCookies('a=1')).toStrictEqual([]);
});

test('#readSessionCookies reads none without a cookie header', () => {
  expect(readSessionCookies(null)).toStrictEqual([]);
});

test.each([
  ['a=1; imp_session=v1.2.abc; b=x=y', 'a=1; b=x=y'],
  ['a=1; __Host-imp_session=v1.2.abc', 'a=1'],
  ['imp_session=v1.2.abc; __Host-imp_session=v1.2.abc', null],
  ['imp_session_other=1', 'imp_session_other=1'],
])('#stripSessionCookie turns %p into %p', (header, kept) => {
  expect(stripSessionCookie(header)).toBe(kept);
});
