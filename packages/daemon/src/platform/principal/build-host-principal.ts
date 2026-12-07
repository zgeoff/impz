import type { Principal } from './types';

// The principal of a peer host that signed a move call. It holds no grants: a move call is
// allowed only by the `move` target, which compares the host with the one its ticket was made for.
export function buildHostPrincipal(issuer: string, name: string): Principal {
  return {
    id: { iss: issuer, sub: 'host' },
    kind: 'host',
    display: name,
    leaseDisplay: name,
    grants: [],
    grantable: [],
    imageRefPrefix: null,
    credentialId: issuer,
    revokedBy: [issuer],
    expiresAt: null,
    impId: null,
    canOwn: false,
  };
}
