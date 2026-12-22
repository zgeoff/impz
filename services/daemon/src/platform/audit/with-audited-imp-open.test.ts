import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { readErrorCode } from '../../surface/read-error-code';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { createTestBackground } from '../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { listApiCalls } from '../db/list-api-calls';
import type { ImpTarget } from '../db/read-imp-by-target';
import { createApiAudit } from './api-audit';
import { withAuditedImpOpen } from './with-audited-imp-open';

async function setupTest() {
  const database = await createTestDatabase();

  const audit = createApiAudit({
    background: createTestBackground(),
    db: database.db,
    now: () => 10,
    readErrorCode,
  });

  return {
    audit,
    listCalls: () =>
      listApiCalls(database.db, { kind: 'name', project: null, name: 'dev' }, 10, null),
  };
}

test('#withAuditedImpOpen opens on the imp it read, by that imp, and records the call against it', async () => {
  const ctx = await setupTest();

  const imp = buildMockImpRecord({ name: 'dev' });
  const targets: Readonly<ImpTarget>[] = [];

  await withAuditedImpOpen(
    { audit: ctx.audit, readImp: () => Promise.resolve(imp), now: () => 5 },
    { procedure: 'tunnel:80', actor: { kind: 'token', display: 'ci' }, name: 'dev' },
    (target) => {
      targets.push(target);

      return Promise.resolve('stream');
    },
  );

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(targets).toStrictEqual([{ kind: 'resolved', imp }]);
  expect(calls.map((call) => [call.imp, call.outcome])).toStrictEqual([['dev', 'ok']]);
});

test('#withAuditedImpOpen opens a name that held no imp on a target that no read finds an imp for', async () => {
  const ctx = await setupTest();

  const targets: Readonly<ImpTarget>[] = [];

  await withAuditedImpOpen(
    { audit: ctx.audit, readImp: () => Promise.resolve(undefined), now: () => 5 },
    { procedure: 'tunnel:80', actor: { kind: 'token', display: 'ci' }, name: 'dev' },
    (target) => {
      targets.push(target);

      return Promise.resolve('stream');
    },
  );

  expect(targets).toStrictEqual([{ kind: 'none', name: 'dev' }]);
});

test('#withAuditedImpOpen records a call whose read fails, with that failure, and opens nothing', async () => {
  const ctx = await setupTest();

  const targets: Readonly<ImpTarget>[] = [];

  const failure = new Error('database is locked');

  const opening = withAuditedImpOpen(
    { audit: ctx.audit, readImp: () => Promise.reject(failure), now: () => 5 },
    { procedure: 'tunnel:80', actor: { kind: 'token', display: 'ci' }, name: 'dev' },
    (target) => {
      targets.push(target);

      return Promise.resolve('stream');
    },
  );

  await expect(opening).rejects.toBe(failure);

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(targets).toStrictEqual([]);

  expect(calls.map((call) => [call.imp, call.outcome])).toStrictEqual([
    ['dev', 'INTERNAL_SERVER_ERROR'],
  ]);
});
