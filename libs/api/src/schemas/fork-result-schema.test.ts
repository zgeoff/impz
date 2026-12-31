import { expect, test } from 'bun:test';
import {
  ForkResultSchema,
  GrantNotCopiedReasonSchema,
  GrantNotCopiedSchema,
} from './fork-result-schema';

test.each(['not-grantable', 'clash', 'no-secret'])(
  '#GrantNotCopiedReasonSchema accepts the %s reason',
  (input) => {
    expect(GrantNotCopiedReasonSchema.safeParse(input).data).toBe(input);
  },
);

test('#GrantNotCopiedReasonSchema rejects the unknown reason expired', () => {
  const result = GrantNotCopiedReasonSchema.safeParse('expired');

  expect(result.error?.issues).toPartiallyContain({ path: [], code: 'invalid_value' });
});

test('#GrantNotCopiedSchema accepts a secret and a reason', () => {
  const payload = { secret: 'github', reason: 'clash' } as const;

  expect(GrantNotCopiedSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#GrantNotCopiedSchema rejects a secret that is not a valid secret name', () => {
  const result = GrantNotCopiedSchema.safeParse({ secret: 'GitHub', reason: 'clash' });

  expect(result.error?.issues).toPartiallyContain({
    path: ['secret'],
    message: 'must be a lowercase letter followed by up to 30 lowercase letters, digits or hyphens',
  });
});

test('#GrantNotCopiedSchema rejects a reason outside the reason list', () => {
  const result = GrantNotCopiedSchema.safeParse({ secret: 'github', reason: 'expired' });

  expect(result.error?.issues).toPartiallyContain({ path: ['reason'], code: 'invalid_value' });
});

test('#ForkResultSchema accepts a fork from an impd before the grants report', () => {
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
  } as const;

  expect(ForkResultSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ForkResultSchema accepts a fork with grants it did not get', () => {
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    grantsNotCopied: [{ secret: 'github', reason: 'not-grantable' }],
  } as const;

  expect(ForkResultSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ForkResultSchema accepts a fork whose grant copy failed', () => {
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    grantsNotCopied: [],
    grantsError: 'the database is locked',
  } as const;

  expect(ForkResultSchema.safeParse(payload).data).toStrictEqual(payload);
});

test('#ForkResultSchema rejects a grant reason outside the reason list', () => {
  const result = ForkResultSchema.safeParse({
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    grantsNotCopied: [{ secret: 'github', reason: 'expired' }],
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['grantsNotCopied', 0, 'reason'],
    code: 'invalid_value',
  });
});

test('#ForkResultSchema rejects a fork that is not a valid imp', () => {
  const result = ForkResultSchema.safeParse({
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    grantsNotCopied: [{ secret: 'github', reason: 'not-grantable' }],
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['vcpus'], code: 'too_small' });
});
