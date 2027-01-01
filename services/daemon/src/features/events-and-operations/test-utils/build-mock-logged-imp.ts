import { faker } from '@faker-js/faker';
import type { LoggedImp } from '../types';

export function buildMockLoggedImp(overrides: Partial<LoggedImp> = {}): LoggedImp {
  return {
    id: faker.string.uuid(),
    name: 'imp-a',
    project: null,
    owner: null,
    labels: {},
    isHidden: false,
    readFull: () => {
      throw new Error('this imp has no full view');
    },
    showThen: () => {
      throw new Error('this imp has no view of then');
    },
    ...overrides,
  };
}
