import { expect, mock, test } from 'bun:test';
import type { ApiAudit } from '../../platform/audit/api-audit';
import { buildStubExecBackend } from '../../test-utils/imps/build-stub-exec-backend';
import { buildStubEventWriter } from '../../test-utils/platform/build-stub-event-writer';
import { buildStubAgentExecStream } from '../../test-utils/vm/build-stub-agent-exec-stream';
import { buildAuditedBackend } from './build-audited-backend';

test('it audits a terminal exec as a console, with what it failed with', () => {
  const failure = new Error('dev is stopped');

  const stub = buildStubExecBackend({ exec: failure });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record },
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  expect(audited.openExec('dev', { argv: ['bash'], tty: true })).rejects.toBe(failure);

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'console',
      actor: { kind: 'dashboard', display: 'laptop' },
      impName: 'dev',
      startedAt: 5,
    },
    failure,
  );
});

test('it audits a plain exec as an exec, with no failure once it opens', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record },
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'exec',
      actor: { kind: 'dashboard', display: 'laptop' },
      impName: 'dev',
      startedAt: 5,
    },
    null,
  );
});

test('it audits the tar tool as cp', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record },
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['imp-agent', 'tar'], tty: false }, 'cp');

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'cp',
      actor: { kind: 'dashboard', display: 'laptop' },
      impName: 'dev',
      startedAt: 5,
    },
    null,
  );
});

test('it audits an attach as an attach', () => {
  const failure = new Error('no such session');

  const stub = buildStubExecBackend({ attach: failure });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record },
    actor: { kind: 'dashboard', display: 'laptop' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  expect(audited.openAttach('dev', { session: 's1' })).rejects.toBe(failure);

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'attach',
      actor: { kind: 'dashboard', display: 'laptop' },
      impName: 'dev',
      startedAt: 5,
    },
    failure,
  );
});

test('it audits an exec in the agent as exec-agent', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const record = mock<ApiAudit['record']>();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record },
    actor: { kind: 'token', display: 'admin' },
    events: buildStubEventWriter(),
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec');

  expect(record).toHaveBeenCalledExactlyOnceWith(
    {
      procedure: 'exec-agent',
      actor: { kind: 'token', display: 'admin' },
      impName: 'dev',
      startedAt: 5,
    },
    null,
  );
});

test('it publishes an exec in the agent once the agent took it, naming only the command', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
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

test('it publishes nothing for an exec in the agent that the agent refused', () => {
  const failure = new Error('AGENT_OUTDATED');

  const stub = buildStubExecBackend({ exec: failure });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  expect(
    audited.openExec('dev', { argv: ['sh'], tty: true, outer: true }, 'outer-exec'),
  ).rejects.toBe(failure);

  expect(events.written).toStrictEqual([]);
});

test('it publishes nothing for a plain exec', async () => {
  const stub = buildStubExecBackend({ exec: buildStubAgentExecStream().stream });
  const events = buildStubEventWriter();

  const audited = buildAuditedBackend({
    backend: stub.backend,
    audit: { record: mock<ApiAudit['record']>() },
    actor: { kind: 'token', display: 'admin' },
    events,
    now: () => 5,
  });

  await audited.openExec('dev', { argv: ['ls'], tty: false });

  expect(events.written).toStrictEqual([]);
});
