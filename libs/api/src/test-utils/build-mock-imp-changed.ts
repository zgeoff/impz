import { faker } from '@faker-js/faker';
import { EVENT_VERSION } from '../schemas/imp-event-schema';
import type { ImpEvent } from '../schemas/imp-event-schema';
import { buildMockImp } from './build-mock-imp';

type ImpChanged = Extract<ImpEvent, { ev: 'ImpChanged' }>;

export function buildMockImpChanged(overrides: Partial<ImpChanged> = {}): ImpChanged {
  return {
    // oxlint-disable-next-line id-length -- `v` is the event format's version field
    v: EVENT_VERSION,
    at: faker.date.past(),
    seq: faker.number.int({ min: 1, max: 100_000 }),
    logId: faker.string.uuid(),
    ev: 'ImpChanged',
    reason: 'booted',
    imp: buildMockImp(),
    ...overrides,
  };
}
