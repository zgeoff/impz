import { expect, test } from 'bun:test';
import { ImpSchema, ImpStateSchema } from './imp-schema';

test.each(['creating', 'running', 'sleeping', 'stopped', 'error'])(
  '#ImpStateSchema accepts the %s state',
  (input) => {
    expect(ImpStateSchema.safeParse(input).data).toBe(input);
  },
);

test('#ImpStateSchema rejects the unknown state paused', () => {
  const result = ImpStateSchema.safeParse('paused');

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});

test('#ImpSchema accepts an imp without its optional fields', () => {
  const payload = {
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  } as const;

  expect(ImpSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ImpSchema accepts an imp with every optional field', () => {
  const payload = {
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    pluggedMib: 0,
    diskUsage: { bytes: 1024, isUpperBound: true },
    public: { auth: 'token' },
    ramMib: 512,
    rssMib: 600,
    sleptAt: new Date('2026-01-02T04:05:06.000Z'),
    holdUntil: new Date('2026-01-02T04:05:06.000Z'),
    error: 'boot failed',
    sessions: 2,
    coldBootReason: 'kernel changed',
    nextBootReason: 'the CPU changed',
    agentSilentSince: new Date('2026-01-02T04:05:06.000Z'),
    outdated: ['kernel', 'agent'],
    resources: {
      wakeCount: 3,
      awakeMs: 60_000,
      sample: {
        measuredAt: new Date('2026-01-02T04:05:06.000Z'),
        cpuPercent: 150,
        cpuThrottledMs: 0,
        netRxBytes: 10,
        netTxBytes: 20,
      },
    },
    move: 'sending',
  } as const;

  expect(ImpSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ImpSchema rejects a name that is not a valid name', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'Dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['name'],
    message: 'must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  });
});

test('#ImpSchema rejects an image that is not a valid name', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'Base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['image'],
    message: 'must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  });
});

test('#ImpSchema rejects a state outside the state list', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'paused',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['state'], code: 'invalid_value' });
});

test('#ImpSchema rejects zero vcpus', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 0,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['vcpus'], code: 'too_small' });
});

test('#ImpSchema rejects a fractional vcpu count', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 1.5,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['vcpus'], code: 'invalid_type' });
});

test('#ImpSchema rejects zero memory', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 0,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['memoryMib'], code: 'too_small' });
});

test('#ImpSchema rejects a zero memory ceiling', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 0,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['maxMemoryMib'], code: 'too_small' });
});

test('#ImpSchema rejects negative plugged memory', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    pluggedMib: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['pluggedMib'], code: 'too_small' });
});

test('#ImpSchema rejects a zero disk size', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 0,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['diskMib'], code: 'too_small' });
});

test('#ImpSchema rejects an ip that is not IPv4', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: 'fd00::2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['ip'], code: 'invalid_format' });
});

test('#ImpSchema rejects a negative slot', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: -1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['slot'], code: 'too_small' });
});

test('#ImpSchema rejects a zero port', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 0,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['port'], code: 'too_small' });
});

test('#ImpSchema rejects a zero HTTP port', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 0,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['httpPort'], code: 'too_small' });
});

test('#ImpSchema rejects a url that is not a URL', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['url'], code: 'invalid_format' });
});

test('#ImpSchema rejects a public auth outside the auth list', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    public: { auth: 'password' },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['public', 'auth'],
    code: 'invalid_value',
  });
});

test('#ImpSchema rejects negative RAM', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    ramMib: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['ramMib'], code: 'too_small' });
});

test('#ImpSchema rejects negative resident memory', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    rssMib: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['rssMib'], code: 'too_small' });
});

test('#ImpSchema rejects a negative session count', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    sessions: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['sessions'], code: 'too_small' });
});

test('#ImpSchema rejects an outdated part outside the part list', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    outdated: ['bios'],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['outdated', 0], code: 'invalid_value' });
});

test('#ImpSchema rejects a zero CPU limit', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 0, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['cpu', 'limit'], code: 'too_small' });
});

test('#ImpSchema rejects a fractional CPU weight', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: null, weight: 1.5 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['cpu', 'weight'],
    code: 'invalid_type',
  });
});

test('#ImpSchema rejects a move state outside the state list', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    move: 'paused',
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['move'], code: 'invalid_value' });
});

test('#ImpSchema rejects a negative exclusive disk usage', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    diskUsage: { bytes: -1, isUpperBound: false },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['diskUsage', 'bytes'],
    code: 'too_small',
  });
});

test('#ImpSchema rejects a negative wake count', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    resources: { wakeCount: -1, awakeMs: 0 },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['resources', 'wakeCount'],
    code: 'too_small',
  });
});

test('#ImpSchema rejects a negative CPU percent in a sample', () => {
  const result = ImpSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    resources: {
      wakeCount: 0,
      awakeMs: 0,
      sample: {
        measuredAt: new Date('2026-01-02T04:05:06.000Z'),
        cpuPercent: -1,
        cpuThrottledMs: 0,
        netRxBytes: 0,
        netTxBytes: 0,
      },
    },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['resources', 'sample', 'cpuPercent'],
    code: 'too_small',
  });
});

test.each([
  { title: 'from an older impd, with neither', extra: {} },
  {
    title: 'with labels and an owner',
    extra: { labels: { tier: 'web' }, owner: { iss: 'host:h1', sub: 'token:t1' } },
  },
])('#ImpSchema parses an imp $title', (row) => {
  const payload = {
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running' as const,
    vcpus: 2,
    memoryMib: 1024,
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    maxMemoryMib: 4096,
    backup: true,
    cpu: { limit: 1.5, weight: 100 },
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    ...row.extra,
  };

  expect(ImpSchema.safeParse(payload).data).toStrictEqual(payload);
});
