import { faker } from '@faker-js/faker';
import type { ImpAttributes } from '@impz/api';

export function buildMockImpAttributes(overrides: Partial<ImpAttributes> = {}): ImpAttributes {
  return {
    id: faker.string.uuid(),
    name: 'imp-a',
    project: null,
    owner: null,
    labels: {},
    ...overrides,
  };
}
