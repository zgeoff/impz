import { faker } from '@faker-js/faker';
import type { Operation } from '../schemas/operation-schema';

export function buildMockOperation(overrides: Partial<Operation> = {}): Operation {
  const at = faker.date.past();

  return {
    id: faker.string.uuid(),
    kind: 'imp.create',
    impId: faker.string.uuid(),
    parentId: null,
    principal: null,
    retryKey: null,
    state: 'succeeded',
    currentStep: null,
    steps: [{ name: 'boot', state: 'succeeded', startedAt: at, endedAt: at }],
    result: null,
    error: null,
    cancelRequested: false,
    revision: faker.number.int({ min: 1, max: 100 }),
    createdAt: at,
    startedAt: at,
    endedAt: at,
    ...overrides,
  };
}
