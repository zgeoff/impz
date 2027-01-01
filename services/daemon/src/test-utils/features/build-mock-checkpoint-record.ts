import { faker } from '@faker-js/faker';
import type { CheckpointRecord } from '../../features/checkpoints/checkpoint-record';

export function buildMockCheckpointRecord(
  overrides: Partial<CheckpointRecord> = {},
): CheckpointRecord {
  return {
    id: `cp-${faker.string.uuid()}`,
    impId: faker.string.uuid(),
    label: faker.word.noun(),
    createdAt: faker.date.past(),
    sizeBytes: faker.number.int({ min: 1, max: 1024 ** 3 }),
    diskBytes: faker.number.int({ min: 1024 ** 3, max: 64 * 1024 ** 3 }),
    storageKey: faker.string.uuid(),
    ...overrides,
  };
}
