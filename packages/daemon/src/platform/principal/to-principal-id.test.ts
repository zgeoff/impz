import { expect, test } from 'bun:test';
import { toPrincipalId } from './to-principal-id';

test.each([
  { title: 'an SSH key', principal: 'key:SHA256:abc', sub: 'ssh:SHA256:abc' },
  {
    title: 'a tailnet user',
    principal: 'tailnet-user:ada@example.com',
    sub: 'tailnet:ada@example.com',
  },
  {
    title: 'a tailnet user whose login is digits',
    principal: 'tailnet-user:42',
    sub: 'tailnet:42',
  },
  {
    title: 'a tailnet node',
    principal: 'tailnet:nRunner1CNTRL',
    sub: 'tailnet-node:nRunner1CNTRL',
  },
  {
    title: 'a tailnet node with a decimal stable ID',
    principal: 'tailnet:42',
    sub: 'tailnet-node:42',
  },
  { title: 'a token', principal: 'token:tok-1', sub: 'token:tok-1' },
  { title: 'an OAuth grant', principal: 'grant:g-1', sub: 'grant:g-1' },
  { title: 'a service client', principal: 'service:billing-bot', sub: 'service:billing-bot' },
  { title: 'a bare service name', principal: 'billing-bot', sub: 'service:billing-bot' },
  { title: 'the root token', principal: 'root', sub: 'token:root' },
])('it maps $title to a principal of this host', (row) => {
  expect(toPrincipalId(row.principal, 'h1')).toStrictEqual({ iss: 'host:h1', sub: row.sub });
});

test('it maps impd to no principal', () => {
  expect(toPrincipalId('impd', 'h1')).toBeNull();
});
