import { expect, onTestFinished, test } from 'bun:test';
import {
  ImpSchema,
  PROCEDURE_LIMITS,
  buildProtocolSchema,
  callerContract,
  publicParts,
} from '@impz/api';
import { readErrorStatus } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ORPCError } from '@orpc/client';
import { waitFor } from '@zgeoff/testing';
import * as z from 'zod';
import { PUBLIC } from './public';

test('#LEASED carries its message and a data schema', () => {
  const error: unknown = PUBLIC.errors.LEASED;

  expect(error).toStrictEqual({
    status: 409,
    tailor: true,
    message: 'The imp is leased',
    data: expect.any(z.ZodType),
  });
});

test('#LEASED accepts the leases the caller may see and the count of others', () => {
  const payload = {
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: 2,
  } as const;

  const result = PUBLIC.errors.LEASED.data.safeParse(payload);

  expect(result.data).toStrictEqual(payload);
});

test('#LEASED rejects a lease on a name that is not a name', () => {
  const result = PUBLIC.errors.LEASED.data.safeParse({
    leases: [
      {
        name: 'Dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: 2,
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 0, 'name'],
    code: 'invalid_format',
  });
});

test('#LEASED rejects a lease end that is not a date', () => {
  const result = PUBLIC.errors.LEASED.data.safeParse({
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: '2026-01-02T03:04:05.000Z',
      },
    ],
    otherCount: 2,
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 0, 'until'],
    code: 'invalid_type',
  });
});

test('#LEASED rejects a negative count of other leases', () => {
  const result = PUBLIC.errors.LEASED.data.safeParse({
    leases: [
      {
        name: 'dev',
        owner: { principal: 'token:ci', display: 'ci', label: 'hold' },
        until: new Date('2026-01-02T03:04:05.000Z'),
      },
    ],
    otherCount: -1,
  });

  expect(result.error?.issues).toPartiallyContain({ path: ['otherCount'], code: 'too_small' });
});

test('#LEASE_NOT_HELD carries its message', () => {
  expect(PUBLIC.errors.LEASE_NOT_HELD).toStrictEqual({
    status: 409,
    message: 'The caller holds no such lease',
  });
});

test('#ImpSchema rejects a negative count of other leases', () => {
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
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
    lastActiveAt: new Date('2026-01-02T04:05:06.000Z'),
    leases: { leases: [], otherCount: -1 },
  });

  expect(result.error?.issues).toPartiallyContain({
    path: ['leases', 'otherCount'],
    code: 'too_small',
  });
});

test('it declares the same flag for the client and the host', () => {
  expect(PUBLIC.flags).toStrictEqual({ leases: 'has no leases' });
});

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('it declares PRECONDITION_FAILED on each procedure that writes', () => {
  const writes = [
    callerContract.leases.acquire,
    callerContract.leases.renew,
    callerContract.leases.release,
    callerContract.imps.hold,
  ];

  expect(
    writes.map((write) => Object.hasOwn(write['~orpc'].errorMap, 'PRECONDITION_FAILED')),
  ).toStrictEqual([true, true, true, true]);
});

test('it refuses a hold on a builder', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');
  await ctx.impd.imps.createImp({ name: 'imp-build-pine', image: 'base', kind: 'builder' });

  await expect(ctx.client.imps.hold({ name: 'imp-build-pine', seconds: 60 })).rejects.toMatchObject(
    { code: 'NOT_FOUND' },
  );
});

test('it reports the parked operation when the wake for a lease cannot undo its launch', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  ctx.fake.agent.version = '0.0.9';

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await expect(
    ctx.client.leases.acquire({ name: 'pine', label: 'work', ttlSeconds: 60 }),
  ).rejects.toMatchObject({
    code: 'PARKED',
    cause: { response: { status: 409 } },
    data: { operationId: expect.any(String), why: expect.stringContaining('survived SIGKILL') },
  });
});

test('it keeps the acquisition running after a caller stops waiting', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.imps.sleep({ name: 'pine' });

  const gate = ctx.fake.hold('wake');

  const limit = new AbortController();

  const acquiring = ctx.client.leases.acquire(
    { name: 'pine', label: 'work', ttlSeconds: 60 },
    { signal: limit.signal },
  );

  await gate.reached;

  limit.abort(new DOMException('No answer', 'TimeoutError'));
  gate.release();

  await expect(acquiring).rejects.toMatchObject({ name: 'TimeoutError' });

  const renewed = await ctx.client.leases.renew({ name: 'pine', label: 'work', ttlSeconds: 60 });

  expect({
    deadline: PROCEDURE_LIMITS.get('leases.acquire')?.deadlineMs,
    label: renewed.owner.label,
  }).toStrictEqual({ deadline: 120_000, label: 'work' });
});

test('it gives a blocked stop the same status in the wire schema and the client', () => {
  const schema = buildProtocolSchema();
  const status = readErrorStatus(new ORPCError('LEASED'));

  expect({ schema: schema.errors['LEASED']?.status, status }).toStrictEqual({
    schema: 409,
    status: 409,
  });
});

test('it lifts the server idle cutoff for a filtered list and skips audit', () => {
  expect({
    liftsIdle: PROCEDURE_LIMITS.get('leases.list')?.liftsIdle,
    access: callerContract.leases.list['~orpc'].meta['access'],
  }).toStrictEqual({
    liftsIdle: true,
    access: { on: 'any', scope: 'exec', filter: 'name', audit: false },
  });
});

test('it leaves one audit row for a lease that it gives and one for a lease that it refuses', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.leases.acquire({ name: 'pine', label: 'job', ttlSeconds: 60 });

  await expect(
    ctx.client.leases.acquire({ name: 'oak', label: 'job', ttlSeconds: 60 }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await ctx.client.leases.release({ name: 'pine', label: 'job' });

  const rows = await waitFor(async () => {
    const calls = await ctx.client.audit.calls({});

    // the release came last, so its row means that the rows before it are in
    expect(calls.map((call) => call.procedure)).toContain('leases.release');

    return calls;
  });

  const acquired = rows.filter((call) => call.procedure === 'leases.acquire');

  expect(acquired.map((call) => call.outcome)).toIncludeSameMembers(['ok', 'NOT_FOUND']);
});

test.each([
  ['source', PUBLIC],
  ['generated contract', publicParts.leases],
])('it takes the label hold in the %s for a release alone', (_title, part) => {
  const inputs = {
    acquire: part.procedures.leases.acquire.input,
    renew: part.procedures.leases.renew.input,
  };

  const release = part.procedures.leases.release.input;

  const takes = (label: string) => ({
    acquire: inputs.acquire.safeParse({ name: 'dev', label, ttlSeconds: 60 }).success,
    renew: inputs.renew.safeParse({ name: 'dev', label, ttlSeconds: 60 }).success,
    release: release.safeParse({ name: 'dev', label }).success,
  });

  expect([takes('work'), takes('hold')]).toStrictEqual([
    { acquire: true, renew: true, release: true },
    { acquire: false, renew: false, release: true },
  ]);
});

test('it records the imp for a release and leaves the filtered list out of the audit log', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'pine' });

  await ctx.client.leases.acquire({ name: 'pine', label: 'job', ttlSeconds: 60 });
  await ctx.client.leases.list({ name: 'pine' });
  await ctx.client.leases.release({ name: 'pine', label: 'job' });

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({});

    const seen = calls.filter(
      (call) => call.procedure === 'leases.list' || call.procedure === 'leases.release',
    );

    expect(seen.map((call) => [call.procedure, call.imp])).toStrictEqual([
      ['leases.release', 'pine'],
    ]);
  });
});
