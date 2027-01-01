import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { createImage } from '../../../impd/images/create-image';
import { openStandaloneAccessTables } from '../../../impd/open-standalone-access-tables';
import { ImpdError } from '../../../platform/errors/impd-error';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestBackground } from '../../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { buildMockNewImage } from '../../../test-utils/services/build-mock-new-image';
import { listApiCalls } from '../storage/list-api-calls';
import { createApiAudit, findImpName, toAuditedImp } from './api-audit';

async function setupTest() {
  const database = await createTestDatabase();
  const storage = await openStandaloneAccessTables(database.db);

  const clock = { at: 0 };

  const audit = createApiAudit({
    background: createTestBackground(),
    storage,
    log: buildImpdLog('audit'),
    now: () => clock.at,
    readErrorCode: (error) =>
      error instanceof ImpdError ? String(error.code) : 'INTERNAL_SERVER_ERROR',
  });

  return { db: database.db, storage, clock, audit };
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
    title: 'the imp a reference resolved to',
    reference: 'shop/pr-142',
    found: { id: 'imp-1', project: 'shop', name: 'pr-142' },
    imp: { id: 'imp-1', project: 'shop', name: 'pr-142' },
  },
  {
    title: 'the project and name of a reference to no imp',
    reference: 'shop/pr-142',
    found: null,
    imp: { id: null, project: 'shop', name: 'pr-142' },
  },
  {
    title: 'the plain name of a reference to no imp',
    reference: 'dev',
    found: null,
    imp: { id: null, project: null, name: 'dev' },
  },
  {
    title: 'no imp for an ID of no imp',
    reference: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    found: null,
    imp: null,
  },
  {
    title: 'the text of a reference that does not parse',
    reference: 'Not An Imp',
    found: null,
    imp: { id: null, project: null, name: 'Not An Imp' },
  },
  { title: 'no imp for no reference', reference: null, found: null, imp: null },
])('#toAuditedImp records $title', (row) => {
  expect(toAuditedImp(row.reference, row.found)).toStrictEqual(row.imp);
});

test('#record writes a call with no failure as ok, with its duration', async () => {
  const ctx = await setupTest();

  ctx.clock.at = 1000;

  ctx.audit.record(
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
      detail: 'port 22',
    },
    null,
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(
      ctx.storage,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

    expect(rows).toHaveLength(1);

    return rows;
  });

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

test('#record writes the code of a refused call', async () => {
  const ctx = await setupTest();

  ctx.audit.record(
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
    },
    new ImpdError('INVALID_STATE', { message: 'dev is stopped' }),
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(
      ctx.storage,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.outcome)).toStrictEqual(['INVALID_STATE']);
});

test('#record writes a call that failed with a plain error as INTERNAL_SERVER_ERROR', async () => {
  const ctx = await setupTest();

  ctx.audit.record(
    {
      procedure: 'exec',
      actor: { kind: 'token', display: 'ci' },
      imp: { id: null, project: null, name: 'dev' },
      startedAt: 990,
    },
    new Error('socket closed'),
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(
      ctx.storage,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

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
    const rows = await listApiCalls(
      ctx.storage,
      { kind: 'name', project: null, name: 'dev' },
      10,
      null,
    );

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.durationMs)).toStrictEqual([0]);
});

test('#createApiAudit logs a row it could not write', async () => {
  const ctx = await setupTest();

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
