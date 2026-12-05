import { expect, mock, test } from 'bun:test';
import { buildMockImp } from '@impz/api/test-utils/build-mock-imp';
import { Procedure, call } from '@orpc/server';
import type { ImpRecord } from '../platform/db/list-imps';
import { buildMockAuthenticated } from '../test-utils/identity/build-mock-authenticated';
import { buildMockImpRecord } from '../test-utils/imps/build-mock-imp-record';
import { createImplementer } from './create-implementer';

function setupTest() {
  const readImpRecord = mock<(name: string) => Promise<ImpRecord | undefined>>(() =>
    Promise.resolve(buildMockImpRecord({ name: 'dev-a' })),
  );

  const record = mock(() => {});

  const implementer = createImplementer({
    broker: { readSecretGeneration: () => Promise.resolve(null) },
    imps: { readImpRecord },
    images: { readImage: () => Promise.resolve(undefined) },
    audit: { record },
    now: () => 0,
  });

  return { implementer, readImpRecord, record };
}

test('it runs a procedure whose metadata lets the caller in', () => {
  const ctx = setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const procedure = ctx.implementer.system.info.handler(handler);

  expect(
    call(procedure, undefined, {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toThrow();

  expect(handler).toHaveBeenCalledOnce();
});

test('it refuses a procedure without access metadata at a path the contract rules, before its handler runs', () => {
  const ctx = setupTest();

  const handler = mock((): never => {
    throw new Error('the handler ran');
  });

  const implemented = ctx.implementer.system.info.handler(handler);

  const stripped = new Procedure({ ...implemented['~orpc'], meta: {} });

  expect(
    call(stripped, undefined, {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['system', 'info'],
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'this call has no access rule' });

  expect(handler).not.toHaveBeenCalled();
});

test('it reads the imp a call names once for the access check, the builder refusal and the audit', async () => {
  const ctx = setupTest();

  const procedure = ctx.implementer.imps.sleep.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['imps', 'sleep'],
    },
  );

  await outcome.catch(() => null);

  expect(outcome).rejects.toThrow();
  expect(ctx.readImpRecord).toHaveBeenCalledTimes(1);
});

test('it records a failed destroy of a missing name against no imp, after one read of the name', async () => {
  const ctx = setupTest();

  ctx.readImpRecord.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.destroy.handler((): never => {
    throw new Error('the handler ran');
  });

  const outcome = call(
    procedure,
    { name: 'dev-a' },
    {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['imps', 'destroy'],
    },
  );

  await outcome.catch(() => null);

  expect(outcome).rejects.toThrow();
  expect(ctx.readImpRecord).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({ procedure: 'imps.destroy', impName: 'dev-a', imp: null }),
    expect.anything(),
  );
});

test('it records a successful destroy of a name that was missing at the read against no imp, without reading the name again', async () => {
  const ctx = setupTest();

  ctx.readImpRecord.mockImplementation(() => Promise.resolve(undefined));

  const procedure = ctx.implementer.imps.destroy.handler(() => ({}));

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['imps', 'destroy'],
    },
  );

  expect(ctx.readImpRecord).toHaveBeenCalledTimes(1);

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({ procedure: 'imps.destroy', impName: 'dev-a', imp: null }),
    null,
  );
});

test('it records a successful create against the imp it made, found by the ID in its output', async () => {
  const ctx = setupTest();
  const made = buildMockImpRecord({ name: 'dev-a', id: 'imp-made', project: 'garden' });

  ctx.readImpRecord
    .mockImplementationOnce(() => Promise.resolve(undefined))
    .mockImplementation(() => Promise.resolve(made));

  const procedure = ctx.implementer.imps.create.handler(() =>
    buildMockImp({ name: 'dev-a', id: 'imp-made' }),
  );

  await call(
    procedure,
    { name: 'dev-a' },
    {
      context: { ...buildMockAuthenticated({ scope: 'manage', imps: null }), ends: null },
      path: ['imps', 'create'],
    },
  );

  expect(ctx.record).toHaveBeenCalledWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: 'garden' },
    }),
    null,
  );
});
