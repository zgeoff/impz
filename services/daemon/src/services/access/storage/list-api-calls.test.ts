import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { buildMockNewApiCall } from '../../../test-utils/platform/build-mock-new-api-call';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { API_AUDIT_ROWS, listApiCalls, writeApiCall } from './list-api-calls';

test('#writeApiCall keeps the row count at its cap', async () => {
  const ctx = await createTestDatabase();

  await sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${API_AUDIT_ROWS})
    INSERT INTO api_audit (at, procedure, actor, imp_name, outcome, duration_ms)
    SELECT i, 'imps.stop', 'token', 'dev', 'ok', 1 FROM n`.execute(ctx.db);

  await writeApiCall(ctx.db, buildMockNewApiCall({ at: new Date(API_AUDIT_ROWS) }));

  const count = await ctx.db
    .selectFrom('api_audit')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirstOrThrow();

  expect(count.count).toBe(API_AUDIT_ROWS);
});

test('#writeApiCall drops the oldest row once the log is past its cap', async () => {
  const ctx = await createTestDatabase();

  await sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${API_AUDIT_ROWS})
    INSERT INTO api_audit (at, procedure, actor, imp_name, outcome, duration_ms)
    SELECT i, 'imps.stop', 'token', CASE WHEN i = 0 THEN 'oldest' ELSE 'dev' END, 'ok', 1
    FROM n`.execute(ctx.db);

  await writeApiCall(ctx.db, buildMockNewApiCall({ at: new Date(API_AUDIT_ROWS) }));

  const calls = await listApiCalls(
    ctx.db,
    { kind: 'name', project: null, name: 'oldest' },
    10,
    null,
  );

  expect(calls).toStrictEqual([]);
});

test('#listApiCalls lists the calls that named one imp', async () => {
  const ctx = await createTestDatabase();

  await writeApiCall(ctx.db, buildMockNewApiCall({ impName: 'other' }));

  await writeApiCall(
    ctx.db,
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

  const calls = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'new' }, 10, null);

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
  const ctx = await createTestDatabase();

  await writeApiCall(ctx.db, buildMockNewApiCall({ impName: 'dev', procedure: 'imps.stop' }));

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ impName: 'dev', impProject: 'shop', procedure: 'imps.start' }),
  );

  const calls = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

  expect(calls.map((call) => call.procedure)).toStrictEqual(['imps.stop']);
});

test('#listApiCalls leaves out the actor name and imp of an older row that named neither', async () => {
  const ctx = await createTestDatabase();

  await ctx.db
    .insertInto('api_audit')
    .values({ at: 1, procedure: 'images.add', actor: 'token', outcome: 'ok', duration_ms: 3 })
    .execute();

  const calls = await listApiCalls(ctx.db, null, 10, null);

  expect(calls).toStrictEqual([
    { at: new Date(1), procedure: 'images.add', actor: 'token', outcome: 'ok', durationMs: 3 },
  ]);
});

test('#listApiCalls lists at most the limit, newest first', async () => {
  const ctx = await createTestDatabase();

  for (const procedure of ['imps.create', 'imps.stop', 'imps.start', 'imps.sleep']) {
    await writeApiCall(ctx.db, buildMockNewApiCall({ procedure }));
  }

  const calls = await listApiCalls(ctx.db, null, 3, null);

  expect(calls.map((call) => call.procedure)).toStrictEqual([
    'imps.sleep',
    'imps.start',
    'imps.stop',
  ]);
});

test('#listApiCalls lists only the calls of imps that the filter accepts', async () => {
  const ctx = await createTestDatabase();

  for (const impName of ['dev-a', 'dev-b', 'prod', null]) {
    await writeApiCall(ctx.db, buildMockNewApiCall({ impName }));
  }

  const matching = await listApiCalls(
    ctx.db,
    null,
    10,
    (imp) => imp.name?.startsWith('dev-') === true,
  );

  expect(matching.map((call) => call.imp)).toStrictEqual(['dev-b', 'dev-a']);
});

test('#listApiCalls keeps the reference an image add’s pull resolved', async () => {
  const ctx = await createTestDatabase();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({
      procedure: 'images.add',
      impName: null,
      detail: `docker.io/library/busybox@sha256:${'b'.repeat(64)}`,
    }),
  );

  const calls = await listApiCalls(ctx.db, null, 10, null);

  expect(calls.map((call) => call.detail)).toStrictEqual([
    `docker.io/library/busybox@sha256:${'b'.repeat(64)}`,
  ]);
});

test('#listApiCalls fills the limit from older calls when newer ones are not accepted', async () => {
  const ctx = await createTestDatabase();

  for (const impName of ['dev-a', 'dev-b', 'prod', 'prod', 'prod']) {
    await writeApiCall(ctx.db, buildMockNewApiCall({ impName }));
  }

  const matching = await listApiCalls(
    ctx.db,
    null,
    2,
    (imp) => imp.name?.startsWith('dev-') === true,
  );

  expect(matching.map((call) => call.imp)).toStrictEqual(['dev-b', 'dev-a']);
});

test('#listApiCalls hands the filter the project and ID that a call recorded', async () => {
  const ctx = await createTestDatabase();

  await writeApiCall(
    ctx.db,
    buildMockNewApiCall({ impName: 'web', impId: 'id-1', impProject: 'acme' }),
  );

  const seen: unknown[] = [];

  await listApiCalls(ctx.db, null, 10, (imp) => {
    seen.push(imp);

    return true;
  });

  expect(seen).toStrictEqual([{ id: 'id-1', name: 'web', project: 'acme' }]);
});
