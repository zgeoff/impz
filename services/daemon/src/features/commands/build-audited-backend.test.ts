import { expect, mock, test } from 'bun:test';
import type { ApiAudit } from '../../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../../services/access/audit/with-audited-imp-open';
import { buildMockImpRecord } from '../../test-utils/imps/build-mock-imp-record';
import { buildStubExecBackend } from '../../test-utils/imps/build-stub-exec-backend';
import { buildStubEventWriter } from '../../test-utils/platform/build-stub-event-writer';
import { buildStubAgentExecStream } from '../../test-utils/vm/build-stub-agent-exec-stream';
import { buildAuditedBackend } from './build-audited-backend';
import { buildToolRequest } from './build-tool-request';

test('it audits a terminal exec as a console, with what it failed with', async () => {
  const failure = new Error('dev is stopped');

  const stub = buildStubExecBackend({ exec: failure });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  const opening = audited.openExec('dev', { argv: ['bash'], tty: true });

  await expect(opening).rejects.toBe(failure);

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'console',
      actor: { kind: 'dashboard', display: 'laptop' },
      imp: { id: 'imp-dev', project: null, name: 'dev' },
      startedAt: 5,
    },
    failure,
  );
});

test('it audits a plain exec as an exec, with no failure once it opens', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'exec',
      actor: { kind: 'dashboard', display: 'laptop' },
      imp: { id: 'imp-dev', project: null, name: 'dev' },
      startedAt: 5,
    },
    null,
  );
});

test('it audits the tar tool as cp', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['imp-agent', 'tar'], tty: false }, 'cp');

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'cp',
      actor: { kind: 'dashboard', display: 'laptop' },
      imp: { id: 'imp-dev', project: null, name: 'dev' },
      startedAt: 5,
    },
    null,
  );
});

test('it audits an attach as an attach', async () => {
  const failure = new Error('no such session');

  const stub = buildStubExecBackend({ attach: failure });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  const attaching = audited.openAttach('dev', { session: 's1' });

  await expect(attaching).rejects.toBe(failure);

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'attach',
      actor: { kind: 'dashboard', display: 'laptop' },
      imp: { id: 'imp-dev', project: null, name: 'dev' },
      startedAt: 5,
    },
    failure,
  );
});

test('it audits an exec in the agent as exec-agent', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec');

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'exec-agent',
      actor: { kind: 'token', display: 'admin' },
      imp: { id: 'imp-dev', project: null, name: 'dev' },
      startedAt: 5,
    },
    null,
  );
});

test('it publishes an exec in the agent once the agent took it, naming only the command', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openExec(
    'dev',
    { argv: ['sh', '-c', 'secret args'], tty: true, outer: true },
    'outer-exec',
  );

  expect(events.written).toStrictEqual([
    {
      at: 5,
      ev: 'AgentExec',
      impId: 'imp-dev',
      name: 'dev',
      actor: 'token',
      actorName: 'admin',
      tty: true,
      command: 'sh',
    },
  ]);
});

test('it publishes an exec in the agent under the plain name of the imp, whatever the caller called it by', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: {
      ...stub.backend,
      openExec: async (name, request, feature, target) => ({
        ...(await stub.backend.openExec(name, request, feature, target)),
        impId: 'imp-pr-52',
        name: 'pr-52',
      }),
    },
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () =>
      Promise.resolve(buildMockImpRecord({ id: 'imp-pr-52', name: 'pr-52', project: 'forge' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openExec('forge/pr-52', { argv: ['sh'], tty: true, outer: true }, 'outer-exec');

  expect(events.written).toStrictEqual([
    {
      at: 5,
      ev: 'AgentExec',
      impId: 'imp-pr-52',
      name: 'pr-52',
      actor: 'token',
      actorName: 'admin',
      tty: true,
      command: 'sh',
    },
  ]);
});

test('it publishes nothing for an exec in the agent that the agent refused', async () => {
  const failure = new Error('AGENT_OUTDATED');

  const stub = buildStubExecBackend({ exec: failure });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  const opening = audited.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec');

  await expect(opening).rejects.toBe(failure);

  expect(events.written).toStrictEqual([]);
});

test('it publishes nothing for a plain exec', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(events.written).toStrictEqual([]);
});

test('it publishes nothing for a copy', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openExec('dev', buildToolRequest('tar', ['create', '/srv/app']), 'cp');

  expect(events.written).toStrictEqual([]);
});

test('it publishes nothing for an attach', async () => {
  const stub = buildStubExecBackend({ attach: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(buildMockImpRecord({ id: 'imp-dev', name: 'dev' })),
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openAttach('dev', { session: 'main' });

  expect(events.written).toStrictEqual([]);
});

test('it audits an exec against the imp its name held when the exec opened', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();
  const imp = buildMockImpRecord({ id: 'imp-dev', name: 'dev' });

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(imp),
    actor: { kind: 'token', display: 'ci' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'exec',
      actor: { kind: 'token', display: 'ci' },
      imp: { id: imp.id, project: null, name: 'dev' },
      startedAt: 5,
    },
    null,
  );
});

test('it opens an exec on the imp it records, by that imp', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();
  const imp = buildMockImpRecord({ id: 'imp-before', name: 'dev' });

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.resolve(imp),
    actor: { kind: 'token', display: 'ci' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(stub.opens).toStrictEqual([
    {
      kind: 'exec',
      name: 'dev',
      request: { argv: ['ls'], tty: false },
      feature: undefined,
      target: { kind: 'resolved', imp, reference: 'dev' },
    },
  ]);

  expect(record).toHaveBeenCalledWith(
    expect.objectContaining({ imp: { id: 'imp-before', project: null, name: 'dev' } }),
    null,
  );
});

test('it opens an attach on the imp it records and keeps the caller’s reference', async () => {
  const stub = buildStubExecBackend({ attach: buildStubAgentExecStream().stream });
  const imp = buildMockImpRecord({ id: 'imp-before', name: 'dev' });

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(imp),
    actor: { kind: 'token', display: 'ci' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openAttach(imp.id, { session: 's1' });

  expect(stub.opens).toStrictEqual([
    {
      kind: 'attach',
      name: imp.id,
      request: { session: 's1' },
      target: { kind: 'resolved', imp, reference: imp.id },
    },
  ]);
});

test('it opens an exec on a name that held no imp on a target that no read finds an imp for', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    readImp: () => Promise.resolve(undefined),
    actor: { kind: 'token', display: 'ci' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(stub.opens.map((open) => open.target)).toStrictEqual([{ kind: 'none', name: 'dev' }]);
});

test('it records an exec whose read of the name fails, with that failure, and opens nothing', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const failure = new Error('database is locked');

  const audited = buildAuditedBackend({
    recordOpen: withAuditedImpOpen,
    backend: stub.backend,
    audit: { record },
    readImp: () => Promise.reject(failure),
    actor: { kind: 'token', display: 'ci' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  const opening = audited.openExec('dev', { argv: ['ls'], tty: false });

  await expect(opening).rejects.toBe(failure);

  expect({ opens: stub.opens, calls: record.mock.calls }).toStrictEqual({
    opens: [],
    calls: [
      [
        {
          procedure: 'exec',
          actor: { kind: 'token', display: 'ci' },
          imp: { id: null, project: null, name: 'dev' },
          startedAt: 5,
        },
        failure,
      ],
    ],
  });
});
