import { faker } from '@faker-js/faker';
import type { NewImp } from '../../platform/db/list-imps';

// Slot 0 of the default subnet, 10.66.0.0/16, has the guest address 10.66.0.2, so the two
// go together.
export function buildMockNewImp(overrides: Partial<NewImp> = {}): NewImp {
  return {
    name: faker.string.alpha({ length: 8, casing: 'lower' }),
    imageName: faker.string.alpha({ length: 8, casing: 'lower' }),
    imageArtifactId: null,
    imageDigest: `sha256:${faker.string.hexadecimal({ length: 64, casing: 'lower', prefix: '' })}`,
    vcpus: faker.number.int({ min: 1, max: 4 }),
    memoryMib: faker.helpers.arrayElement([256, 512, 1024, 2048]),
    slot: 0,
    ip: '10.66.0.2',
    ...overrides,
  };
}
