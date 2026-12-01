import { faker } from '@faker-js/faker';
import { buildFirecrackerHandle } from '../../vm/imps-contract/vm-handle';
import type { ElasticImp } from '../../vm/memory/memory-controller';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';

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
    paths: buildImpPaths('/data', id),
    agentVersion: faker.system.semver(),
    ...overrides,
  };
}
