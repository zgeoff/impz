import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createImage } from '../../../platform/db/create-image';
import { createImp } from '../../../platform/db/list-imps';
import { ImpdError } from '../../../platform/errors/impd-error';
import { buildMockNewImage } from '../../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createTestBackground } from '../../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { listApiCalls } from '../storage/list-api-calls';
import { resolveAccessTables } from '../storage/resolve-access-tables';
import { createApiAudit, findImpName, toAuditedImp, withAuditedOpen } from './api-audit';

async function setupTest() {
  const database = await createTestDatabase();

  const clock = { at: 0 };

  const audit = createApiAudit({
    background: createTestBackground(),
    db: database.db,
    now: () => clock.at,
    readErrorCode: (error) =>
      error instanceof ImpdError ? String(error.code) : 'INTERNAL_SERVER_ERROR',
  });

  return { db: database.db, clock, audit };
}

test.each([
  ['imps.stop', { name: 'dev' }, 'dev'],
  ['checkpoints.create', { name: 'dev', label: 'before' }, 'dev'],
  ['files.write', { name: 'dev', path: 'notes/today.json', content: '{}' }, 'dev'],
  ['imps.create', { name: 'fresh' }, 'fresh'],
  ['imps.create', {}, null],
  ['moves.send', { name: 'dev', to: 'https://peer', ticket: 't' }, 'dev'],
  ['services.remove', { name: 'dev', service: 'web' }, 'dev'],
  ['checkpoints.restore', { name: 'dev', checkpoint: 'job' }, 'dev'],
  ['networks.join', { network: 'lan', name: 'dev' }, 'dev'],
  ['networks.create', { name: 'lan' }, null],
  ['images.add', { name: 'snap', imp: 'dev' }, 'dev'],
  ['images.addStream', { name: 'snap', imp: 'dev' }, 'dev'],
  ['secrets.add', { name: 'gh', value: 'v' }, null],
  ['images.remove', { name: 'ubuntu' }, null],
  ['imps.stop', { name: 42 }, null],
  ['imps.list', null, null],
])('#findImpName reads the imp of %s from %j as %p', (procedure, input, expected) => {
  expect(findImpName(procedure, input)).toBe(expected);
});

test.each([
  {
    title: 'the record a reference resolved to',
    reference: 'shop/pr-142',
    record: { id: 'imp-1', project: 'shop', name: 'pr-142' },
    imp: { id: 'imp-1', project: 'shop', name: 'pr-142' },
  },
  {
    title: 'the project and name of a reference to no imp',
    reference: 'shop/pr-142',
    record: undefined,
    imp: { id: null, project: 'shop', name: 'pr-142' },
  },
  {
    title: 'the plain name of a reference to no imp',
    reference: 'dev',
    record: undefined,
    imp: { id: null, project: null, name: 'dev' },
  },
  {
    title: 'no imp for an ID of no imp',
    reference: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    record: undefined,
    imp: null,
  },
  {
    title: 'the text of a reference that does not parse',
    reference: 'Not An Imp',
    record: undefined,
    imp: { id: null, project: null, name: 'Not An Imp' },
  },
  { title: 'no imp for no reference', reference: null, record: undefined, imp: null },
])('#toAuditedImp records $title', (row) => {
  expect(toAuditedImp(row.reference, row.record)).toStrictEqual(row.imp);
});

test('#withAuditedOpen records an open that succeeds as ok, with its duration', async () => {
  const ctx = await setupTest();

  ctx.clock.at = 1000;

  const opened = await withAuditedOpen(
    ctx.audit,
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
      detail: 'port 22',
    },
    () => Promise.resolve('stream'),
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(opened).toBe('stream');

  expect(calls).toStrictEqual([
    {
      at: new Date(1000),
      procedure: 'ssh',
      actor: 'ssh',
      actorName: 'laptop',
      imp: 'dev',
      outcome: 'ok',
      durationMs: 10,
      detail: 'port 22',
    },
  ]);
});

test('#withAuditedOpen records the code of a refused open and rethrows its error', async () => {
  const ctx = await setupTest();

  const refusal = new ImpdError('INVALID_STATE', { message: 'dev is stopped' });

  const opening = withAuditedOpen(
    ctx.audit,
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
    },
    () => Promise.reject(refusal),
  );

  await expect(opening).rejects.toBe(refusal);

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.outcome)).toStrictEqual(['INVALID_STATE']);
});

test('#withAuditedOpen records an open that throws a plain error as INTERNAL_SERVER_ERROR', async () => {
  const ctx = await setupTest();

  const opening = withAuditedOpen(
    ctx.audit,
    {
      procedure: 'exec',
      actor: { kind: 'token', display: 'ci' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
    },
    () => Promise.reject(new Error('socket closed')),
  );

  await expect(opening).rejects.toThrowWithMessage(Error, 'socket closed');

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.outcome)).toStrictEqual(['INTERNAL_SERVER_ERROR']);
});

test('#createApiAudit records a call that started after the clock reads as taking 0 ms', async () => {
  const ctx = await setupTest();

  ctx.clock.at = 1000;

  ctx.audit.record(
    {
      procedure: 'imps.stop',
      actor: { kind: 'token', display: 'root' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 1200,
    },
    null,
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, { kind: 'name', project: null, name: 'dev' }, 10, null);

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.durationMs)).toStrictEqual([0]);
});

test('#createApiAudit logs a row it could not write', async () => {
  const ctx = await setupTest();

  await resolveAccessTables(ctx.db);

  await ctx.db.schema.dropTable('api_audit').execute();

  const logs = captureImpdLogs();

  ctx.audit.record(
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
    },
    null,
  );

  await waitFor(() => {
    expect(logs).not.toBeEmpty();
  });

  expect(logs).toStrictEqual(['WARNING impd.audit ssh: no such table: api_audit']);
});

test('#record writes the imp it is given, not the imp with no project that holds its name', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  ctx.audit.record(
    {
      procedure: 'imps.fork',
      actor: { kind: 'token', display: 'ci' },
      imp: { id: null, project: 'shop', name: 'dev' },
      startedAt: 0,
    },
    null,
  );

  const rows = await waitFor(async () => {
    const found = await ctx.db.selectFrom('api_audit').selectAll().execute();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(rows[0]).toMatchObject({ imp_name: 'dev', imp_id: null, imp_project: 'shop' });
});

test('#record writes the imp it is given for an imp that no longer exists', async () => {
  const ctx = await setupTest();

  ctx.audit.record(
    {
      procedure: 'imps.remove',
      actor: { kind: 'token', display: 'ci' },
      imp: { id: 'imp-gone', project: null, name: 'gone' },
      startedAt: 0,
    },
    null,
  );

  const rows = await waitFor(async () => {
    const found = await ctx.db.selectFrom('api_audit').selectAll().execute();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(rows[0]).toMatchObject({ imp_name: 'gone', imp_id: 'imp-gone', imp_project: null });
});
