import { faker } from '@faker-js/faker';
import { toCoreImpID } from '../../../core/to-core-imp-id';
import type { LeaseRow } from '../types';

export function buildMockLeaseRow(overrides: Partial<LeaseRow> = {}): LeaseRow {
  return {
    impID: toCoreImpID(faker.string.uuid()),
    principal: `token:${faker.string.uuid()}`,
    label: faker.word.verb(),
    display: faker.word.noun(),
    until: null,
    createdAt: faker.date.past().getTime(),
    ...overrides,
  };
}
