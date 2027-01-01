import { faker } from '@faker-js/faker';
import type { Changed } from '../schemas/build-changed-schema';

export function buildMockRemoval(overrides: Partial<Changed<null>> = {}): Changed<null> {
  return {
    operationID: faker.string.uuid(),
    state: 'succeeded',
    result: null,
    error: null,
    ...overrides,
  };
}
