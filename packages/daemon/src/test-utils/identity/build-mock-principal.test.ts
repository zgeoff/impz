import { expect, test } from 'bun:test';
import { buildMockPrincipal } from './build-mock-principal';

test('it builds a principal with a manage grant on every imp', () => {
  const principal = buildMockPrincipal();

  expect(principal).toStrictEqual({
    id: { iss: 'host:test', sub: expect.toStartWith('token:') },
    kind: 'token',
    display: expect.toBeString(),
    leaseDisplay: expect.toBeString(),
    grants: [{ scope: 'manage', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: expect.toBeString(),
    revokedBy: [expect.toBeString()],
    expiresAt: null,
    impId: null,
    canOwn: true,
  });
});

test('it takes an override', () => {
  expect(buildMockPrincipal({ kind: 'ssh' }).kind).toBe('ssh');
});
