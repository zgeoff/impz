import { expect, test } from 'bun:test';
import { toLegacyPrincipal } from './to-legacy-principal';

test.each([
  { title: 'the root token', stored: 'token:root', legacy: 'root' },
  { title: 'an SSH key', stored: 'ssh:SHA256:abc', legacy: 'key:SHA256:abc' },
  {
    title: 'a tailnet user',
    stored: 'tailnet:ada@example.com',
    legacy: 'tailnet-user:ada@example.com',
  },
  { title: 'a tailnet node', stored: 'tailnet:n123', legacy: 'tailnet:n123' },
  { title: 'a token', stored: 'token:tok-1', legacy: 'token:tok-1' },
  { title: 'an OAuth grant', stored: 'grant:g-1', legacy: 'grant:g-1' },
  { title: 'a service client', stored: 'service:billing-bot', legacy: 'service:billing-bot' },
  {
    title: 'a string stored before principal IDs',
    stored: 'key:SHA256:abc',
    legacy: 'key:SHA256:abc',
  },
])('it maps $title to the string an older impd stores', (row) => {
  expect(toLegacyPrincipal(row.stored)).toBe(row.legacy);
});
