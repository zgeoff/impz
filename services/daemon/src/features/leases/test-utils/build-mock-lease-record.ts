import { faker } from '@faker-js/faker';

export function buildMockLeaseRecord(
  overrides: {
    imp_id?: string;
    principal?: string;
    label?: string;
    display?: string;
    until?: number | null;
    created_at?: number;
  } = {},
) {
  return {
    imp_id: faker.string.uuid(),
    principal: `token:${faker.string.uuid()}`,
    label: faker.word.verb(),
    display: faker.word.noun(),
    until: null,
    created_at: faker.date.past().getTime(),
    ...overrides,
  };
}
