import { faker } from '@faker-js/faker';
import { buildCredentialHash } from '../build-credential-hash';
import type { Exposure } from '../types';

export function buildMockExposure(overrides: Partial<Exposure> = {}): Exposure {
  return {
    auth: 'basic',
    user: faker.internet.username(),
    hash: buildCredentialHash(faker.string.alphanumeric(43)),
    ...overrides,
  };
}
