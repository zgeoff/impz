import { expect, test } from 'bun:test';
import { ForkResultSchema } from './fork-result-schema';

test('it accepts a fork that got everything of its source', () => {
  const payload = {
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    backup: true,
    cpu: { limit: null, weight: 100 },
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    left: [],
  } as const;

  expect(ForkResultSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('it accepts a fork with what stayed behind, each with its reason', () => {
  const payload = {
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    backup: true,
    cpu: { limit: null, weight: 100 },
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    left: [{ what: 'secret github', why: 'not yours to give' }],
  } as const;

  expect(ForkResultSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('it rejects something left behind with no reason', () => {
  const result = ForkResultSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    backup: true,
    cpu: { limit: null, weight: 100 },
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    left: [{ what: 'secret github' }],
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['left', 0, 'why'],
    code: 'invalid_type',
  });
});

test('it rejects a fork that is not a valid imp', () => {
  const result = ForkResultSchema.safeParse({
    id: 'imp-1',
    name: 'dev',
    image: 'base',
    state: 'running',
    vcpus: 0,
    memoryMib: 1024,
    maxMemoryMib: 1024,
    backup: true,
    cpu: { limit: null, weight: 100 },
    diskMib: 4096,
    ip: '10.0.0.2',
    slot: 1,
    port: 7001,
    httpPort: 8080,
    url: 'https://dev.example.com',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    left: [],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['vcpus'], code: 'too_small' });
});
