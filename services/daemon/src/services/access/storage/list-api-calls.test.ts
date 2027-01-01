import { expect, test } from 'bun:test';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { buildMockNewApiCall } from '../../../test-utils/platform/build-mock-new-api-call';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedApiAuditHistory } from '../../../test-utils/platform/seed-api-audit-history';
import { API_AUDIT_ROWS, listApiCalls, writeApiCall } from './list-api-calls';

async function setupTest() {
  const database = await createTestDatabase();

  return { db: database.db, storage: await openStandaloneAccessTables(database.db) };
}

test('#writeApiCall keeps the row count at its cap', async () => {
  const ctx = await setupTest();

  await seedApiAuditHistory(ctx.db, API_AUDIT_ROWS);
  await writeApiCall(ctx.storage, buildMockNewApiCall({ at: new Date(API_AUDIT_ROWS) }));

  const count = await ctx.db
    .selectFrom('api_audit')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirstOrThrow();

  expect(count.count).toBe(API_AUDIT_ROWS);
});

test('#writeApiCall drops the oldest row once the log is past its cap', async () => {
  const ctx = await setupTest();

  await seedApiAuditHistory(ctx.db, API_AUDIT_ROWS);
  await writeApiCall(ctx.storage, buildMockNewApiCall({ at: new Date(API_AUDIT_ROWS) }));

  const calls = await listApiCalls(
    ctx.storage,
    { kind: 'name', project: null, name: 'oldest' },
    10,
    null,
  );

  expect(calls).toStrictEqual([]);
});

test('#listApiCalls lists the calls that named one imp', async () => {
  const ctx = await setupTest();

  await writeApiCall(ctx.storage, buildMockNewApiCall({ impName: 'other' }));

  await writeApiCall(
    ctx.storage,
    buildMockNewApiCall({
      at: new Date(2),
      procedure: 'imps.create',
      actor: 'dashboard',
      actorName: 'laptop',
      impName: 'new',
      outcome: 'CONFLICT',
      durationMs: 12,
    }),
  );

  const calls = await listApiCalls(
    ctx.storage,
    { kind: 'name', project: null, name: 'new' },
    10,
    null,
  );

  expect(calls).toStrictEqual([
    {
      at: new Date(2),
      procedure: 'imps.create',
      actor: 'dashboard',
      actorName: 'laptop',
      imp: 'new',
      outcome: 'CONFLICT',
      durationMs: 12,
    },
  ]);
});

test('#listApiCalls leaves out of a named imp’s calls those of a project imp of the same name', async () => {
  const ctx = await setupTest();

  await writeApiCall(ctx.storage, buildMockNewApiCall({ impName: 'dev', procedure: 'imps.stop' }));

  await writeApiCall(
    ctx.storage,
    buildMockNewApiCall({ impName: 'dev', impProject: 'shop', procedure: 'imps.start' }),
  );

  const calls = await listApiCalls(
    ctx.storage,
    { kind: 'name', project: null, name: 'dev' },
    10,
    null,
  );

  expect(calls.map((call) => call.procedure)).toStrictEqual(['imps.stop']);
});

test('#listApiCalls leaves out the actor name and imp of an older row that named neither', async () => {
  const ctx = await setupTest();

  await writeApiCall(ctx.storage, {
    ...buildMockNewApiCall({
      at: new Date(1),
      procedure: 'images.add',
      actor: 'token',
      outcome: 'ok',
      durationMs: 3,
    }),
    actorName: null,
    impName: null,
  });

  const calls = await listApiCalls(ctx.storage, null, 10, null);

  expect(calls).toStrictEqual([
    { at: new Date(1), procedure: 'images.add', actor: 'token', outcome: 'ok', durationMs: 3 },
  ]);
});

test('#listApiCalls lists at most the limit, newest first', async () => {
  const ctx = await setupTest();

  for (const procedure of ['imps.create', 'imps.stop', 'imps.start', 'imps.sleep']) {
    await writeApiCall(ctx.storage, buildMockNewApiCall({ procedure }));
  }

  const calls = await listApiCalls(ctx.storage, null, 3, null);

  expect(calls.map((call) => call.procedure)).toStrictEqual([
    'imps.sleep',
    'imps.start',
    'imps.stop',
  ]);
});

test('#listApiCalls lists only the calls of imps that the filter accepts', async () => {
  const ctx = await setupTest();

  for (const impName of ['dev-a', 'dev-b', 'prod', null]) {
    await writeApiCall(ctx.storage, buildMockNewApiCall({ impName }));
  }

  const matching = await listApiCalls(
    ctx.storage,
    null,
    10,
    (imp) => imp.name?.startsWith('dev-') === true,
  );

  expect(matching.map((call) => call.imp)).toStrictEqual(['dev-b', 'dev-a']);
});

test('#listApiCalls keeps the reference an image add’s pull resolved', async () => {
  const ctx = await setupTest();

  await writeApiCall(
    ctx.storage,
    buildMockNewApiCall({
      procedure: 'images.add',
      impName: null,
      detail: `docker.io/library/busybox@sha256:${'b'.repeat(64)}`,
    }),
  );

  const calls = await listApiCalls(ctx.storage, null, 10, null);

  expect(calls.map((call) => call.detail)).toStrictEqual([
    `docker.io/library/busybox@sha256:${'b'.repeat(64)}`,
  ]);
});

test('#listApiCalls fills the limit from older calls when newer ones are not accepted', async () => {
  const ctx = await setupTest();

  for (const impName of ['dev-a', 'dev-b', 'prod', 'prod', 'prod']) {
    await writeApiCall(ctx.storage, buildMockNewApiCall({ impName }));
  }

  const matching = await listApiCalls(
    ctx.storage,
    null,
    2,
    (imp) => imp.name?.startsWith('dev-') === true,
  );

  expect(matching.map((call) => call.imp)).toStrictEqual(['dev-b', 'dev-a']);
});

test('#listApiCalls hands the filter the project and ID that a call recorded', async () => {
  const ctx = await setupTest();

  await writeApiCall(
    ctx.storage,
    buildMockNewApiCall({ impName: 'web', impId: 'id-1', impProject: 'acme' }),
  );

  const seen: unknown[] = [];

  await listApiCalls(ctx.storage, null, 10, (imp) => {
    seen.push(imp);

    return true;
  });

  expect(seen).toStrictEqual([
    { id: 'id-1', name: 'web', project: 'acme', owner: null, labels: {} },
  ]);
});
