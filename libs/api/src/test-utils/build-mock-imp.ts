import { faker } from '@faker-js/faker';
import type { LEASE_IMP_FIELDS } from '../leases/lease-imp-fields';
import { buildMockLeaseImpFields } from '../leases/test-utils/build-mock-lease-imp-fields';
import type { Fallback } from '../schemas/fallback-schema';
import type { Imp } from '../schemas/imp-schema';

type Nested<T> = T extends Date | Fallback | readonly unknown[] | null
  ? T
  : T extends object
    ? Partial<T>
    : T;

type WholeKey = 'labels' | 'owner' | keyof typeof LEASE_IMP_FIELDS;

type ImpOverrides = {
  readonly [K in Exclude<keyof Imp, WholeKey>]?: Nested<Exclude<Imp[K], undefined>>;
} & { readonly [K in WholeKey]?: Imp[K] };

export function buildMockImp(overrides: ImpOverrides = {}): Imp {
  const createdAt = faker.date.past();
  const lastActiveAt = faker.date.between({ from: createdAt, to: faker.defaultRefDate() });

  const diskUsage: NonNullable<Imp['diskUsage']> = {
    exclusiveBytes: faker.number.int({ min: 0, max: 2 ** 40 }),
    sharedBytes: faker.number.int({ min: 0, max: 2 ** 40 }),
    measuredAt: lastActiveAt,
    isPartial: false,
    isUpperBound: false,
  };

  const publicExposure: NonNullable<Imp['public']> = { auth: 'token' };
  const cpu: NonNullable<Imp['cpu']> = { limit: null, weight: 100 };

  const inner: NonNullable<Imp['inner']> = {
    up: true,
    restarts: faker.number.int({ min: 0, max: 10 }),
    lastError: faker.lorem.sentence(),
  };

  const resources: NonNullable<Imp['resources']> = {
    wakeCount: faker.number.int({ min: 0, max: 1000 }),
    awakeMs: faker.number.int({ min: 0, max: 86_400_000 }),
  };

  // Keys in the order impd encodes them, so the JSON text of an imp matches
  // impd's.
  const defaults: Imp = {
    id: faker.string.uuid(),
    name: faker.helpers.fromRegExp(/[a-z][a-z0-9-]{2,12}/u),
    image: faker.helpers.fromRegExp(/[a-z][a-z0-9-]{2,12}/u),
    state: 'running',
    kind: 'user',
    vcpus: faker.number.int({ min: 1, max: 32 }),
    memoryMib: faker.number.int({ min: 128, max: 16_384 }),
    maxMemoryMib: faker.number.int({ min: 16_384, max: 65_536 }),
    pluggedMib: faker.number.int({ min: 0, max: 4096 }),
    diskMib: faker.number.int({ min: 1024, max: 65_536 }),
    diskUsage,
    ip: faker.internet.ipv4(),
    slot: faker.number.int({ min: 0, max: 255 }),
    port: faker.number.int({ min: 1, max: 65_535 }),
    httpPort: faker.number.int({ min: 1, max: 65_535 }),
    url: faker.internet.url(),
    public: publicExposure,
    createdAt,
    lastActiveAt,
    lastRequestAt: lastActiveAt,
    ramMib: faker.number.int({ min: 0, max: 16_384 }),
    rssMib: faker.number.int({ min: 0, max: 16_384 }),
    sleptAt: createdAt,
    holdUntil: faker.date.soon({ refDate: lastActiveAt }),
    ...buildMockLeaseImpFields(),
    error: faker.lorem.sentence(),
    sessions: faker.number.int({ min: 0, max: 8 }),
    coldBootReason: faker.lorem.sentence(),
    agentSilentSince: lastActiveAt,
    inner,
    outdated: [],
    cpu,
    resources,
    move: 'sending',
  };

  return {
    ...defaults,
    ...overrides,
    diskUsage: { ...diskUsage, ...overrides.diskUsage },
    public: { ...publicExposure, ...overrides.public },
    inner: { ...inner, ...overrides.inner },
    cpu: { ...cpu, ...overrides.cpu },
    resources: { ...resources, ...overrides.resources },
  };
}
