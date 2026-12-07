import { faker } from '@faker-js/faker';
import type { TokenRecord } from '../../platform/db/list-token-records';
import { hashSecret } from '../../platform/secrets/hash-secret';

export function buildMockTokenRecord(overrides: Partial<TokenRecord> = {}): TokenRecord {
  return {
    id: faker.string.alphanumeric(16),
    name: faker.string.alpha({ length: 10, casing: 'lower' }),
    secretHash: hashSecret(faker.string.alphanumeric(43)).toString('hex'),
    scope: 'manage',
    imps: null,
    grants: null,
    grantable: [],
    imageRefPrefix: null,
    createdAt: faker.date.past(),
    ...overrides,
  };
}
