import { faker } from '@faker-js/faker';
import { buildCredentialHash } from '../../features/public-exposure/build-credential-hash';
import type { StoredPublicAuth } from '../../platform/db/list-imps';

export function buildMockStoredPublicAuth(
  overrides: Partial<StoredPublicAuth> = {},
): StoredPublicAuth {
  return {
    auth: 'basic',
    user: faker.internet.username(),
    hash: buildCredentialHash(faker.string.alphanumeric(43)),
    ...overrides,
  };
}
