import { expect, mock, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { Procedure, call } from '@orpc/server';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildCredentialGoneError } from '../platform/errors/build-credential-gone-error';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { createImplementer } from './create-implementer';

async function setupTest() {
  const database = await createTestDatabase();

  const db = database.db;

  const readImpRecordByRef = mock<(ref: ImpRef) => Promise<ImpRecord | undefined>>(() =>
    Promise.resolve(buildMockImpRecord({ name: 'dev-a' })),
  );

  const record = mock(() => {});

  const implementer = createImplementer({
    db,
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps: { readImpRecordByRef },
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record },
    now: () => 0,
  });

  return { implementer, readImpRecordByRef, record };
}

test('it runs a procedure whose metadata lets the caller in', async () => {
  const ctx = await setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const procedure = ctx.implementer.system.info.handler(handler);

  await expect(
    call(procedure, undefined, {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toThrow();

  expect(handler).toHaveBeenCalledOnce();
});

test('it refuses a procedure without access metadata at a path the contract rules, before its handler runs', async () => {
  const ctx = await setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const implemented = ctx.implementer.system.info.handler(handler);

  const stripped = new Procedure({ ...implemented['~orpc'], meta: {} });

  await expect(
    call(stripped, undefined, {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'this call has no access rule' });

  expect(handler).not.toHaveBeenCalled();
});

test('it reads the imp a call names once for the access check, the builder refusal and the audit', async () => {
  const ctx = await setupTest();

  const procedure = ctx.implementer.imps.sleep.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'sleep'],
    },
  );

  await outcome.catch(() => null);

  await expect(outcome).rejects.toThrow();

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);
});

test('it records a failed destroy of a missing name by that name with no imp ID, after one read of the name', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.destroy.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'destroy'],
    },
  );

  await outcome.catch(() => null);

  await expect(outcome).rejects.toThrow();

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.destroy',
      imp: { id: null, project: null, name: 'dev-a' },
    }),
    expect.anything(),
  );
});

test('it records a successful destroy of a name that was missing at the read with no imp ID, without reading the name again', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.destroy.handler(() => ({}));

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'destroy'],
    },
  );

  expect(ctx.readImpRecordByRef).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.destroy',
      imp: { id: null, project: null, name: 'dev-a' },
    }),
    null,
  );
});

test('it records a successful create against the ID in its output, not an imp that the new name reads as', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation(() =>
    Promise.resolve(buildMockImpRecord({ name: 'dev-a', id: 'imp-other' })),
  );

  const procedure = ctx.implementer.imps.create.handler(() =>
    buildMockImp({ name: 'dev-a', id: 'imp-made' }),
  );

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: null, name: 'dev-a' },
    }),
    null,
  );
});

test('it records a successful fork against the ID in its output and the source project, with no read by that ID', async () => {
  const ctx = await setupTest();

  ctx.readImpRecordByRef.mockImplementation((ref) =>
    ref.kind === 'id'
      ? Promise.reject(new Error('the audit read the new imp by its ID'))
      : Promise.resolve(buildMockImpRecord({ name: ref.name, project: ref.project })),
  );

  const procedure = ctx.implementer.imps.fork.handler(() =>
    buildMockImp({ name: 'dev', id: 'imp-made', project: 'shop' }),
  );

  await call(
    procedure,
    { source: 'shop/pr-142', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.fork',
      imp: { id: 'imp-made', project: 'shop', name: 'dev' },
    }),
    null,
  );
});

test('it records a fork whose source read failed, by its new name in the source project, and never runs it', async () => {
  const ctx = await setupTest();

  const failure = new Error('source read failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => buildMockImp({ name: 'dev', id: 'imp-made' }));
  const procedure = ctx.implementer.imps.fork.handler(handler);

  const forking = call(
    procedure,
    { source: 'shop/pr-142', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  await expect(forking).rejects.toThrow();

  await Promise.allSettled([forking]);

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.fork',
      imp: { id: null, project: 'shop', name: 'dev' },
    }),
    failure,
  );
});

test('it records a fork whose source named by ID failed to read with no imp, not the new name with no project', async () => {
  const ctx = await setupTest();

  const failure = new Error('source read failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => buildMockImp({ name: 'dev', id: 'imp-made' }));
  const procedure = ctx.implementer.imps.fork.handler(handler);

  const forking = call(
    procedure,
    { source: '0b7a3f64-5717-4562-b3fc-2c963f66afa6', name: 'dev' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'fork'],
    },
  );

  await expect(forking).rejects.toThrow();

  await Promise.allSettled([forking]);

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({ procedure: 'imps.fork', imp: null }),
    failure,
  );
});

test('it records a destroy whose read of the imp failed once, by the project and name it spells, and never runs it', async () => {
  const ctx = await setupTest();

  const failure = new Error('database is locked');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.reject(failure));

  const handler = mock(() => ({}));
  const procedure = ctx.implementer.imps.destroy.handler(handler);

  const destroying = call(
    procedure,
    { name: 'orchard/plot-7' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'destroy'],
    },
  );

  await expect(destroying).rejects.toThrow();

  await Promise.allSettled([destroying]);

  expect(handler).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.destroy',
      imp: { id: null, project: 'orchard', name: 'plot-7' },
    }),
    failure,
  );
});

test('it records the refusal of an exec ticket whose credential went before the handler finished', async () => {
  const ctx = await setupTest();

  const procedure = ctx.implementer.exec.ticket.handler(() =>
    Promise.reject(buildCredentialGoneError()),
  );

  const calling = call(
    procedure,
    { name: 'dev-a' },
    { context: { principal: buildMockPrincipal(), ends: null }, path: ['exec', 'ticket'] },
  );

  await expect(calling).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([calling]);

  expect(ctx.record).toHaveBeenCalledTimes(1);
});

test('it records a failed create in the project its input names', async () => {
  const ctx = await setupTest();

  const failure = new Error('create failed');

  ctx.readImpRecordByRef.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.create.handler((): never => {
    throw failure;
  });

  const creating = call(
    procedure,
    { name: 'pr-142', project: 'shop' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  await expect(creating).rejects.toThrow();

  await Promise.allSettled([creating]);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: null, project: 'shop', name: 'pr-142' },
    }),
    failure,
  );
});

test('it records a successful create in the project its input names, with a generated name', async () => {
  const ctx = await setupTest();

  const procedure = ctx.implementer.imps.create.handler(() =>
    buildMockImp({ name: 'imp-abcd', id: 'imp-made', project: 'shop' }),
  );

  await call(
    procedure,
    { project: 'shop' },
    {
      context: { principal: buildMockPrincipal(), ends: null },
      path: ['imps', 'create'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: 'shop', name: 'imp-abcd' },
    }),
    null,
  );
});
