import { expect, test } from 'bun:test';
import { buildTunnelOwner } from './reverse-forwards';

test('it distinguishes a replacement tailnet node with the same display name', () => {
  const first = buildTunnelOwner({
    id: { iss: 'host:bay', sub: 'tailnet-node:node-a' },
    credentialId: 'orchard',
    kind: 'tailnet',
    canOwn: true,
  });

  const second = buildTunnelOwner({
    id: { iss: 'host:bay', sub: 'tailnet-node:node-b' },
    credentialId: 'orchard',
    kind: 'tailnet',
    canOwn: true,
  });

  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  expect(first).not.toBe(second);
});

test('it distinguishes two credentials for the same principal', () => {
  const id = { iss: 'host:bay', sub: 'token:reader' };

  expect(buildTunnelOwner({ id, kind: 'token', canOwn: true, credentialId: 'first' })).not.toBe(
    buildTunnelOwner({ id, kind: 'token', canOwn: true, credentialId: 'second' }),
  );
});
