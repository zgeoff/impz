import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { toLegacyPrincipal } from './to-legacy-principal';
import { toPrincipalSub } from './to-principal-id';

test.each([
  { title: 'the root token', sub: 'token:root', legacy: 'root' },
  { title: 'an SSH key', sub: 'ssh:SHA256:abc', legacy: 'key:SHA256:abc' },
  {
    title: 'a tailnet user',
    sub: 'tailnet:ada@example.com',
    legacy: 'tailnet-user:ada@example.com',
  },
  { title: 'a tailnet user whose login is digits', sub: 'tailnet:42', legacy: 'tailnet-user:42' },
  { title: 'a tailnet node', sub: 'tailnet-node:nRunner1CNTRL', legacy: 'tailnet:nRunner1CNTRL' },
  {
    title: 'a tailnet node with a decimal stable ID',
    sub: 'tailnet-node:42',
    legacy: 'tailnet:42',
  },
  { title: 'a token', sub: 'token:tok-1', legacy: 'token:tok-1' },
  { title: 'an OAuth grant', sub: 'grant:g-1', legacy: 'grant:g-1' },
  { title: 'a service client', sub: 'service:billing-bot', legacy: 'service:billing-bot' },
])('it maps the sub of $title to the string an older impd stores', (row) => {
  expect(toLegacyPrincipal(row.sub)).toBe(row.legacy);
});

test.each([
  { title: 'the root token', legacy: 'root' },
  { title: 'an SSH key', legacy: 'key:SHA256:abc' },
  { title: 'a tailnet user', legacy: 'tailnet-user:ada@example.com' },
  { title: 'a tailnet user whose login is digits', legacy: 'tailnet-user:42' },
  { title: 'a tailnet node', legacy: 'tailnet:nRunner1CNTRL' },
  { title: 'a tailnet node with a decimal stable ID', legacy: 'tailnet:42' },
  { title: 'a token', legacy: 'token:tok-1' },
  { title: 'an OAuth grant', legacy: 'grant:g-1' },
  { title: 'a service client', legacy: 'service:billing-bot' },
])('it gives back the old string of $title from its sub', (row) => {
  const sub = toPrincipalSub(row.legacy);

  invariant(sub !== null);

  expect(toLegacyPrincipal(sub)).toBe(row.legacy);
});
