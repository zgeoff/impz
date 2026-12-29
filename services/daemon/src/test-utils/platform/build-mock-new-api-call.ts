import { faker } from '@faker-js/faker';
import type { NewApiCall } from '../../services/access/storage/list-api-calls';

export function buildMockNewApiCall(overrides: Partial<NewApiCall> = {}): NewApiCall {
  return {
    at: faker.date.recent(),
    procedure: `imps.${faker.word.verb()}`,
    actor: 'token',
    actorName: faker.word.noun(),
    impName: faker.string.alphanumeric({ length: 8, casing: 'lower' }),
    impId: null,
    impProject: null,
    outcome: 'ok',
    durationMs: faker.number.int({ min: 0, max: 60_000 }),
    detail: null,
    ...overrides,
  };
}
