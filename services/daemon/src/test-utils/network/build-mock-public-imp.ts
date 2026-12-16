import { faker } from '@faker-js/faker';
import type { PublicImp } from '../../platform/db/read-public-imp';
import { buildMockStoredPublicAuth } from './build-mock-stored-public-auth';

export function buildMockPublicImp(overrides: Partial<PublicImp> = {}): PublicImp {
  return {
    id: faker.string.uuid(),
    project: null,
    name: 'web',
    state: 'running',
    stored: buildMockStoredPublicAuth(),
    ...overrides,
  };
}
