import { faker } from '@faker-js/faker';
import type { CpuSettings, ImpRecord } from '../../platform/db/list-imps';

type ImpRecordOverrides = Partial<Omit<ImpRecord, 'cpu'>> & { readonly cpu?: Partial<CpuSettings> };

export function buildMockImpRecord(overrides: ImpRecordOverrides = {}): ImpRecord {
  const { cpu, ...rest } = overrides;
  const memoryMib = rest.memoryMib ?? faker.number.int({ min: 256, max: 8192 });

  return {
    id: faker.string.uuid(),

    // a name starts with a letter, so a reference to the imp parses
    name: `${faker.string.alpha({ length: 1, casing: 'lower' })}${faker.string.alphanumeric({ length: 11, casing: 'lower' })}`,
    imageName: faker.string.alpha({ length: 8, casing: 'lower' }),
    imageArtifactId: null,
    imageDigest: `sha256:${faker.string.hexadecimal({ length: 64, casing: 'lower', prefix: '' })}`,
    state: 'running',
    kind: 'user',
    vcpus: faker.number.int({ min: 1, max: 8 }),
    memoryMib,
    maxMemoryMib: memoryMib,
    slot: faker.number.int({ min: 0, max: 4095 }),
    ip: faker.internet.ipv4(),
    createdAt: faker.date.past(),
    lastActiveAt: faker.date.recent(),
    lastRequestAt: null,
    sleptAt: null,
    holdUntil: null,
    error: null,
    diskChangedAtMs: null,
    hasOopsHold: false,
    oopsBootId: null,
    vmId: `v_${faker.string.hexadecimal({ length: 32, casing: 'lower', prefix: '' })}`,
    firecrackerVersion: 'v1.17.0',
    httpPort: faker.internet.port(),
    diskBytes: faker.number.int({ min: 1024 ** 3, max: 64 * 1024 ** 3 }),
    isDiskGrowPending: false,
    publicAuth: null,
    wakeCount: faker.number.int({ min: 0, max: 100 }),
    jailUid: faker.number.int({ min: 900_000, max: 965_535 }),
    awakeMs: faker.number.int({ min: 0, max: 86_400_000 }),
    awakeSince: faker.date.recent(),
    isIdentityResetPending: false,
    isBackedUp: true,
    isTrustPending: false,
    moveState: null,
    moveTicketId: null,
    owner: null,
    project: null,
    labels: {},
    servicePorts: {},
    ...rest,
    cpu: { limit: null, weight: 100, ...cpu },
  };
}
