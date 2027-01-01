import { faker } from '@faker-js/faker';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import type { ElasticImp } from '../../core/host-memory/elastic/memory-controller';

export function buildMockElasticImp(overrides: Partial<ElasticImp> = {}): ElasticImp {
  const id = overrides.id ?? faker.string.alphanumeric({ length: 12, casing: 'lower' });
  const memoryMib = overrides.memoryMib ?? faker.helpers.arrayElement([256, 512, 1024]);

  return {
    id,
    name: faker.word.noun(),
    handle: buildFirecrackerHandle(
      `v_${faker.string.hexadecimal({ length: 32, casing: 'lower', prefix: '' })}`,
    ),
    memoryMib,
    maxMemoryMib: memoryMib * 2,
    agentVersion: faker.system.semver(),
    ...overrides,
  };
}
