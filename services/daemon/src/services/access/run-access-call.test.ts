import { expect, mock, test } from 'bun:test';
import type { ImpRef } from '@impz/api';
import { ORPCError } from '@orpc/server';
import { buildMockCoreImp } from '../../test-utils/core/build-mock-core-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { createTestAccess } from '../../test-utils/services/create-test-access';
import type { CheckedImp } from './types';

async function setupTest() {
  const database = await createTestDatabase();

  const readImp = mock<(ref: ImpRef) => Promise<CheckedImp | null>>(() => Promise.resolve(null));
  const record = mock(() => {});

  const access = createTestAccess({
    db: database.db,
    readImp,
    audit: { record },
    now: () => 0,
  });

  const viewer = { principal: buildMockPrincipal({ revokedBy: [] }), nowMs: 0 };

  return {
    runCall: access.runCall,
    readImp,
    record,
    removal: {
      ...viewer,
      procedure: 'imps.remove',
      meta: { access: { on: 'imp', scope: 'manage', fields: ['name'] } },
      onClaimedImp: 'refused',
    } as const,
    creation: {
      ...viewer,
      procedure: 'imps.create',
      meta: { access: { on: 'create', scope: 'manage' } },
      onClaimedImp: 'names no imp',
    } as const,
  };
}

test('it records a failed destroy of a missing name by that name with no imp ID, after one read of the name', async () => {
  const ctx = await setupTest();

  const destroying = ctx.runCall({ ...ctx.removal, input: { name: 'dev-a' } }, () =>
    Promise.reject(new Error('the handler ran')),
  );

  await expect(destroying).resolves.toMatchObject({ code: 'NOT_FOUND' });

  expect(ctx.readImp).toHaveBeenCalledOnce();

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.remove',
      imp: { id: null, project: null, name: 'dev-a' },
    }),
    expect.objectContaining({ code: 'NOT_FOUND' }),
  );
});

test('it records a destroy whose read of the imp failed once, by the project and name it spells, and never runs it', async () => {
  const ctx = await setupTest();

  const failure = new Error('database is locked');

  ctx.readImp.mockRejectedValue(failure);

  const run = mock(() => Promise.resolve({ output: {} }));
  const destroying = ctx.runCall({ ...ctx.removal, input: { name: 'orchard/plot-7' } }, run);

  await expect(destroying).rejects.toThrow('database is locked');

  expect(run).not.toHaveBeenCalled();

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.remove',
      imp: { id: null, project: 'orchard', name: 'plot-7' },
    }),
    failure,
  );
});

test('it refuses a call with no access rule before it looks at the credential', async () => {
  const ctx = await setupTest();

  const gone = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const answer = await ctx.runCall({ ...ctx.removal, principal: gone, meta: {}, input: {} }, () =>
    Promise.reject(new Error('the handler ran')),
  );

  expect(answer).toMatchObject({
    code: 'FORBIDDEN',
    message: 'this call has no access rule',
  });
});

test('it leaves no row of a call that audits its refusals when a remote service refused it', async () => {
  const ctx = await setupTest();

  const remote = new ORPCError('FORBIDDEN');

  const calling = ctx.runCall(
    {
      ...ctx.creation,
      meta: { access: { on: 'host', scope: 'read', audit: 'refusals' } },
      input: {},
    },
    () => Promise.reject(remote),
  );

  await expect(calling).rejects.toBe(remote);

  expect(ctx.record).not.toHaveBeenCalled();
});

test('it records a successful create against the imp its handler names, not an imp that the new name reads as', async () => {
  const ctx = await setupTest();

  ctx.readImp.mockResolvedValue(buildMockCoreImp({ name: 'dev-a', id: 'imp-other' }));

  await ctx.runCall({ ...ctx.creation, input: { name: 'dev-a' } }, (admitted) => {
    admitted.auditDetail.imp = { name: 'dev-a', id: 'imp-made', project: null };

    return Promise.resolve({ output: {} });
  });

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: null, name: 'dev-a' },
    }),
    null,
  );
});

test('it records a successful create in the project its input names, with a generated name', async () => {
  const ctx = await setupTest();

  await ctx.runCall({ ...ctx.creation, input: { project: 'shop' } }, (admitted) => {
    admitted.auditDetail.imp = { name: 'imp-abcd', id: 'imp-made', project: 'shop' };

    return Promise.resolve({ output: {} });
  });

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: 'imp-made', project: 'shop', name: 'imp-abcd' },
    }),
    null,
  );
});

test('it records a failed create in the project its input names', async () => {
  const ctx = await setupTest();

  const failure = new Error('create failed');

  const creating = ctx.runCall(
    { ...ctx.creation, input: { name: 'pr-142', project: 'shop' } },
    () => Promise.reject(failure),
  );

  await expect(creating).rejects.toThrow('create failed');

  expect(ctx.record).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      procedure: 'imps.create',
      imp: { id: null, project: 'shop', name: 'pr-142' },
    }),
    failure,
  );
});
