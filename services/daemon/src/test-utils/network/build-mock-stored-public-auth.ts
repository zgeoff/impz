import { faker } from '@faker-js/faker';
import type { StoredPublicAuth } from '../../platform/db/list-imps';
import { buildCredentialHash } from '../../platform/http/proxy/build-credential-hash';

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
