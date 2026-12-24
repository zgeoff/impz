import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { toCaller } from './to-caller';

test('it owns things by its ID, and shows a tailnet user’s node name in place of the login', () => {
  const caller = toCaller(
    buildMockPrincipal({
      kind: 'tailnet',
      id: { iss: 'host:h', sub: 'tailnet:alice@example.com' },
      display: 'alice@example.com',
      leaseDisplay: 'laptop',
    }),
    0,
  );

  expect(caller.owner).toStrictEqual({
    storedID: 'tailnet-user:alice@example.com',
    display: 'laptop',
  });
});

test('it owns nothing for a principal with no stable identity', () => {
  const caller = toCaller(buildMockPrincipal({ kind: 'tailnet', canOwn: false }), 0);

  expect(caller.owner).toBeNull();
});

test.each([
  { stored: 'key:SHA256:abc', isOwn: true },
  { stored: 'key:SHA256:other', isOwn: false },
])('it answers whether $stored is its own ID as an older impd stored it', (row) => {
  const caller = toCaller(
    buildMockPrincipal({ kind: 'ssh', id: { iss: 'host:h', sub: 'ssh:SHA256:abc' } }),
    0,
  );

  expect(caller.isOwnerOf(row.stored)).toBe(row.isOwn);
});
