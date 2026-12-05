import { faker } from '@faker-js/faker';
import type { Principal } from '../../platform/principal/types';

export function buildMockPrincipal(overrides: Partial<Principal> = {}): Principal {
  const tokenId = overrides.credentialId ?? faker.string.uuid();
  const display = overrides.display ?? faker.word.noun();

  return {
    id: { iss: 'host:test', sub: `token:${tokenId}` },
    kind: 'token',
    display,
    leaseDisplay: display,
    grants: [{ scope: 'manage', on: 'all' }],
    grantable: [],
    imageRefPrefix: null,
    credentialId: tokenId,
    revokedBy: [tokenId],
    expiresAt: null,
    impId: null,
    canOwn: true,
    ...overrides,
  };
}
