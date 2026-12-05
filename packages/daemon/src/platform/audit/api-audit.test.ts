import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { readErrorCode } from '../../surface/read-error-code';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createImage } from '../db/create-image';
import { listApiCalls } from '../db/list-api-calls';
import { createImp } from '../db/list-imps';
import { ImpdError } from '../errors/impd-error';
import { createApiAudit, findImpName, withAuditedOpen } from './api-audit';

async function setupTest() {
  const database = await createTestDatabase();

  const clock = { at: 0 };

  const audit = createApiAudit({
    db: database.db,
    now: () => clock.at,
    readErrorCode,
  });

  return { db: database.db, clock, audit };
}

test.each([
  ['imps.stop', { name: 'dev' }, {}, 'dev'],
  ['checkpoints.create', { name: 'dev', label: 'before' }, {}, 'dev'],
  ['files.write', { name: 'dev', path: 'notes/today.json', content: '{}' }, {}, 'dev'],
  ['imps.create', {}, { name: 'fresh' }, 'fresh'],
  ['moves.send', { name: 'dev', to: 'https://peer', ticket: 't' }, {}, 'dev'],
  ['services.remove', { name: 'dev', service: 'web' }, {}, 'dev'],
  ['leases.release', { name: 'dev', label: 'job' }, {}, 'dev'],
  ['networks.join', { network: 'lan', name: 'dev' }, {}, 'dev'],
  ['networks.create', { name: 'lan' }, {}, null],
  ['images.add', { name: 'snap', imp: 'dev' }, {}, 'dev'],
  ['images.addStream', { name: 'snap', imp: 'dev' }, {}, 'dev'],
  ['secrets.add', { name: 'gh', value: 'v' }, {}, null],
  ['images.delete', { name: 'ubuntu' }, {}, null],
  ['imps.stop', { name: 42 }, {}, null],
  ['imps.list', null, [], null],
])(
  '#readImpName reads the imp of %s from %j and %j as %p',
  (procedure, input, output, expected) => {
    expect(findImpName(procedure, input, output)).toBe(expected);
  },
);

test('#withAuditedOpen records an open that succeeds as ok, with its duration', async () => {
  const ctx = await setupTest();

  ctx.clock.at = 1000;

  const opened = await withAuditedOpen(
    ctx.audit,
    {
      procedure: 'ssh',
      actor: { kind: 'ssh', display: 'laptop' },
      impName: 'dev',
      startedAt: 990,
      detail: 'port 22',
    },
    () => Promise.resolve('stream'),
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, 'dev', 10, null);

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
    { procedure: 'ssh', actor: { kind: 'ssh', display: 'laptop' }, impName: 'dev', startedAt: 990 },
    () => Promise.reject(refusal),
  );

  expect(opening).rejects.toBe(refusal);

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, 'dev', 10, null);

    expect(rows).toHaveLength(1);

    return rows;
  });

  expect(calls.map((call) => call.outcome)).toStrictEqual(['INVALID_STATE']);
});

test('#withAuditedOpen records an open that throws a plain error as INTERNAL_SERVER_ERROR', async () => {
  const ctx = await setupTest();

  const opening = withAuditedOpen(
    ctx.audit,
    { procedure: 'exec', actor: { kind: 'token', display: 'ci' }, impName: 'dev', startedAt: 990 },
    () => Promise.reject(new Error('socket closed')),
  );

  expect(opening).rejects.toThrowWithMessage(Error, 'socket closed');

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, 'dev', 10, null);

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
      impName: 'dev',
      startedAt: 1200,
    },
    null,
  );

  const calls = await waitFor(async () => {
    const rows = await listApiCalls(ctx.db, 'dev', 10, null);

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
    { procedure: 'ssh', actor: { kind: 'ssh', display: 'laptop' }, impName: 'dev', startedAt: 990 },
    null,
  );

  await waitFor(() => {
    expect(logs).not.toBeEmpty();
  });

  expect(logs).toStrictEqual(['WARNING impd.audit ssh: no such table: api_audit']);
});

test('#record writes the ID of the imp with no project that the call named', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const base = { name: 'dev', imageName: image.name, imageArtifactId: image.id };

  await createImp(ctx.db, buildMockNewImp({ ...base, project: 'shop', slot: 0 }));

  const imp = await createImp(ctx.db, buildMockNewImp({ ...base, slot: 1, ip: '10.66.0.3' }));

  ctx.audit.record(
    {
      procedure: 'imps.stop',
      actor: { kind: 'token', display: 'ci' },
      impName: 'dev',
      startedAt: 0,
    },
    null,
  );

  const rows = await waitFor(async () => {
    const found = await ctx.db.selectFrom('api_audit').selectAll().execute();

    expect(found).toHaveLength(1);

    return found;
  });

  expect(rows[0]).toMatchObject({ imp_name: 'dev', imp_id: imp.id, imp_project: null });
});

test('#record writes the imp it is given for an imp that no longer exists', async () => {
  const ctx = await setupTest();

  ctx.audit.record(
    {
      procedure: 'imps.destroy',
      actor: { kind: 'token', display: 'ci' },
      impName: 'gone',
      imp: { id: 'imp-gone', project: null },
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
