import { faker } from '@faker-js/faker';
import type { Completed } from '../../services/secrets-and-grants/credentials/types';

export function buildMockCredential(overrides: Partial<Completed> = {}): Completed {
  return {
    secret: faker.helpers.fromRegExp(/[a-z][a-z0-9-]{2,12}/u),
    headers: { authorization: `Bearer ${faker.string.alphanumeric(24)}` },
    origin: `https://${faker.internet.domainName()}`,
    wantsIdentity: false,
    isFiltered: false,
    ...overrides,
  };
}
