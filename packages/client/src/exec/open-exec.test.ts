import { expect, onTestFinished, test } from 'bun:test';
import { RequestSchema, encodeAgentMessage } from '@impz/agent-protocol';
import { CONSOLE_SHELL } from '@impz/api';
import {
  STUB_BOOT_ID,
  STUB_FLOOD_BYTES,
  STUB_GENERATION,
  buildStubExecAgent,
} from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { network } from '@impz/shared/test-utils/network';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { ORPCError } from '@orpc/client';
import { waitFor } from '@zgeoff/testing';
import { http } from 'msw';
import { createImpClient } from '../create-imp-client';
import { makeStubImpdWithoutFeature } from '../test-utils/make-stub-impd-without-feature';
import { ExecError } from './exec-error';
import { InvalidResumeError } from './invalid-resume-error';
import { InvalidStateError } from './invalid-state-error';
import { NoSessionError } from './no-session-error';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = 'root-token';

  const harness = await startTestImpd(stack, { rootToken });

  const impd = harness.impd;

  network.use(http.all('http://impd.test/*', (info) => impd.api.app.handle(info.request)));

  const url = harness.url;
  const client = createImpClient({ url, token: rootToken });
  const agent = buildStubExecAgent();

  return {
    stack,
    dataDir: harness.dataDir,
    createTestImage: harness.createTestImage,
    fake: harness.fake,
    impd,
    url,
    client,
    agent,
    rootToken,
  };
}

test('#runCommand collects both streams and the exit code', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const result = await ctx.client.run('dev', ['fail']);

  expect(result).toStrictEqual({
    code: 3,
    signal: null,
    stdout: new TextEncoder().encode('out'),
    stderr: new TextEncoder().encode('err'),
  });
});

test('#runCommand sends its stdin and closes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const result = await ctx.client.run('dev', ['cat'], { stdin: 'hello', cwd: '/srv' });

  expect(new TextDecoder().decode(result.stdout)).toBe('hello');
  expect(ctx.agent.input).toStrictEqual(['hello', 'eof']);
  expect(ctx.agent.requests).toMatchObject([{ argv: ['cat'], tty: false, cwd: '/srv' }]);
});

test('#runCommand drains both streams at once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const result = await ctx.client.run('dev', ['big']);

  expect(result.stdout).toStrictEqual(new Uint8Array(STUB_FLOOD_BYTES).fill(111));
  expect(result.stderr).toStrictEqual(new Uint8Array(STUB_FLOOD_BYTES).fill(101));
});

test('#runCommand sends a stdin over 16 MiB in frames impd takes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  // impd, as Bun serves it, closes a socket that sends one frame over 16 MiB.
  const stdin = 'a'.repeat(17 * 1024 ** 2);

  const result = await ctx.client.run('dev', ['cat'], { stdin });

  expect(result.code).toBe(0);
  expect(result.stdout).toHaveLength(stdin.length);
});

test('#runCommand returns the exit and output of a command that exits as it starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const result = await ctx.client.run('dev', ['fail'], { stdin: 'unread' });

  expect(result).toStrictEqual({
    code: 3,
    signal: null,
    stdout: new TextEncoder().encode('out'),
    stderr: new TextEncoder().encode('err'),
  });
});

test('#runCommand rejects with the agent code of a command that cannot start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const running = ctx.client.run('dev', ['nope']);

  expect(running).rejects.toBeInstanceOf(ExecError);
  expect(running).rejects.toMatchObject({ code: 'EXEC_FAILED' });
});

test('#runCommand rejects with NOT_FOUND for an imp that does not exist', async () => {
  const ctx = await setupTest();

  const running = ctx.client.run('ghost', ['cat']);

  expect(running).rejects.toBeInstanceOf(ORPCError);
  expect(running).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#openExec streams stdout as the command writes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['cat']);

  const reader = handle.stdout.getReader();

  await handle.write('one');

  const first = await reader.read();

  await handle.write(new TextEncoder().encode('two'));

  const second = await reader.read();

  await handle.closeStdin();

  const exit = await handle.exit;

  expect(first.value).toStrictEqual(new TextEncoder().encode('one'));
  expect(second.value).toStrictEqual(new TextEncoder().encode('two'));
  expect(exit).toStrictEqual({ code: 0, signal: null });
});

test('#openExec sends a signal as a signal without a tty', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);

  await handle.started;

  handle.sendSignal('SIGTERM');

  const exit = await handle.exit;

  expect(ctx.agent.input).toStrictEqual(['signal:15']);
  expect(exit).toStrictEqual({ code: null, signal: 'SIGTERM' });
});

test('#openExec rejects with RESTARTING when impd closes the session for a restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  expect(handle.exit).rejects.toMatchObject({ code: 'RESTARTING' });
});

test('#openExec ends the session and its streams on close', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);

  await handle.started;

  handle.close();

  const rest = await handle.stdout.getReader().read();

  expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });
  expect(rest.done).toBeTrue();
});

test('#openExec ends the session on an abort once the command runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const abort = new AbortController();

  const handle = await ctx.client.openExec('dev', ['wait'], { signal: abort.signal });

  await handle.started;

  abort.abort();

  expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec rejects with an AbortError for an abort during the connect', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const abort = new AbortController();

  const handle = await ctx.client.openExec('dev', ['wait'], { signal: abort.signal });

  abort.abort();

  const rest = await handle.stdout.getReader().read();

  expect(handle.started).rejects.toMatchObject({ name: 'AbortError' });
  expect(handle.exit).rejects.toBe(Bun.peek(handle.started));
  expect(rest.done).toBeTrue();
});

test('#openExec rejects with the reason of an abort during the connect', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const abort = new AbortController();
  const reason = new Error('gave up');

  const handle = await ctx.client.openExec('dev', ['wait'], { signal: abort.signal });

  abort.abort(reason);

  expect(handle.exit).rejects.toBe(reason);
});

test('#openExec ends a session whose unread output passes maxUnreadBytes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['big'], { maxUnreadBytes: 64 * 1024 });

  expect(handle.exit).rejects.toBeInstanceOf(ExecError);
  expect(handle.exit).rejects.toMatchObject({ code: 'OUTPUT_OVERFLOW' });
});

test('#openExec stops the command after a break out of the output loop and a cancelled stderr', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['tick']);

  const chunks: Uint8Array[] = [];

  for await (const chunk of handle.stdout) {
    chunks.push(chunk);
    break;
  }

  await handle.stderr.cancel();

  await waitFor(() => {
    expect(ctx.agent.closed).toStrictEqual(['tick']);
  });

  expect(chunks).toStrictEqual([new TextEncoder().encode('tick')]);
  expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec answers started and exit with the same promise on every read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['fail']);

  const reads = [handle.started, handle.started, handle.exit, handle.exit];

  await handle.exit;

  expect(reads[0]).toBe(reads[1]);
  expect(reads[2]).toBe(reads[3]);
});

test('#openExec rejects a write after the exit with CLOSED', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['fail']);

  await handle.exit;

  expect(handle.write('late')).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec does nothing when closing the stdin of a command that already exited', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['fail']);

  await handle.exit;

  expect(handle.closeStdin()).resolves.toBeUndefined();
});

test('#openExec rejects a write after the session failed with why it failed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  await handle.exit.catch(() => null);

  expect(handle.write('late')).rejects.toMatchObject({ code: 'RESTARTING' });
});

test('#openExec resolves a close of the stdin after the session failed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  await handle.exit.catch(() => null);

  expect(handle.closeStdin()).resolves.toBeUndefined();
});

test('#openExec passes a kill grace to the agent and reports that it kills the group', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait'], { killGraceMs: 2000 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeTrue();
  expect(ctx.agent.requests).toMatchObject([{ argv: ['wait'], killGraceMs: 2000 }]);
});

test('#openExec reports no group kill from an agent from before it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['old'], { killGraceMs: 2000 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeFalse();
});

test('#openExec reports no group kill without a kill grace', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['wait']);
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeFalse();
});

test("#openExec starts a command that requires the broker with the broker's variables", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const handle = await ctx.client.openExec('dev', ['fail'], { require: ['broker'] });

  await handle.exit;

  expect(ctx.agent.requests).toMatchObject([
    {
      argv: ['fail'],
      env: expect.toSatisfyAny((entry: string) => entry.startsWith('HTTPS_PROXY=')),
    },
  ]);
});

test('#openExec starts nothing that requires anything on an impd without execRequire', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const older = makeStubImpdWithoutFeature(
    (request) => ctx.impd.api.app.handle(request),
    'execRequire',
  );

  network.use(http.all('http://impd.test/*', (info) => older(info.request)));

  const client = createImpClient({
    url: 'http://impd.test/',
    token: ctx.rootToken,
    connect: (url) => new WebSocket(url.replace('ws://impd.test', ctx.url.replace('http', 'ws'))),
  });

  const handle = await client.openExec('dev', ['tick'], { require: ['broker'] });

  expect(handle.exit).rejects.toBeInstanceOf(ExecError);

  expect(handle.exit).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'impd_outdated' },
  });

  expect(ctx.agent.requests).toStrictEqual([]);
});

test('#openExec starts nothing that drops CAP_SYS_ADMIN on an impd without execDropSysAdmin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const older = makeStubImpdWithoutFeature(
    (request) => ctx.impd.api.app.handle(request),
    'execDropSysAdmin',
  );

  network.use(http.all('http://impd.test/*', (info) => older(info.request)));

  const client = createImpClient({
    url: 'http://impd.test/',
    token: ctx.rootToken,
    connect: (url) => new WebSocket(url.replace('ws://impd.test', ctx.url.replace('http', 'ws'))),
  });

  const handle = await client.openExec('dev', ['tick'], { dropSysAdmin: true });

  expect(handle.exit).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'impd_outdated' },
  });

  expect(ctx.agent.requests).toStrictEqual([]);
});

test('#openExec hands a start that drops CAP_SYS_ADMIN to impd, which refuses an older agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['tick'], { dropSysAdmin: true });

  expect(handle.exit).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });
  expect(ctx.agent.requests).toStrictEqual([]);
});

test('#openConsole opens a login shell with a tty, and sends ^C as a key', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const shell = await ctx.client.openConsole('dev', { cols: 100, rows: 30 });

  await shell.started;

  shell.resize(120, 40);
  shell.sendSignal('SIGINT');

  const exit = await shell.exit;

  expect(ctx.agent.requests).toMatchObject([
    {
      argv: ['/bin/sh', '-c', CONSOLE_SHELL],
      tty: true,
      env: ['TERM=xterm-256color'],
      cols: 100,
      rows: 30,
    },
  ]);

  expect(ctx.agent.input).toStrictEqual(['resize:120x40', '\u0003']);
  expect(exit).toStrictEqual({ code: null, signal: 'SIGINT' });
});

test('#openConsole starts the session it names and reports it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openConsole('dev', { session: 'main', cols: 100, rows: 30 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started).toStrictEqual({
    pid: 42,
    session: 'main',
    created: true,
    groupKill: false,
    output: { continuity: 'none' },
  });

  expect(ctx.agent.requests).toMatchObject([{ tty: true, session: 'main', cols: 100, rows: 30 }]);
});

test('#openConsole asks impd for a log of the session it starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openConsole('dev', { session: 'main', log: true });

  await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(ctx.agent.requests).toMatchObject([{ session: 'main', log: true }]);
});

test('#openAttach streams the replay and rejects with DETACHED on a takeover', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openAttach('dev', 'main', { cols: 80, rows: 24 });
  const first = await handle.stdout.getReader().read();

  await handle.write('taken');

  expect(first.value).toStrictEqual(new TextEncoder().encode('replay'));

  expect(
    ctx.agent.requests.map((request) => encodeAgentMessage(RequestSchema, request)),
  ).toStrictEqual([{ op: 'session.attach', session: 'main', cols: 80, rows: 24 }]);

  expect(handle.exit).rejects.toBeInstanceOf(ExecError);
  expect(handle.exit).rejects.toMatchObject({ code: 'DETACHED', data: { reason: 'taken_over' } });
});

test('#openAttach resumes at its place in the output and gives the offset at the exit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const resumeFrom = { executionGeneration: STUB_GENERATION, offset: 95 };

  const handle = await ctx.client.openAttach('dev', 'counted', { resumeFrom });
  const started = await handle.started;

  const tail = await new Response(handle.stdout).text();

  const exit = await handle.exit;

  expect(
    ctx.agent.requests.map((request) => encodeAgentMessage(RequestSchema, request)),
  ).toStrictEqual([
    {
      op: 'session.attach',
      session: 'counted',
      resume_from: { execution_generation: STUB_GENERATION, offset: 95 },
    },
  ]);

  expect(started.output).toStrictEqual({
    continuity: 'offsets',
    bootId: STUB_BOOT_ID,
    executionGeneration: STUB_GENERATION,
    bufferStart: 0,
    end: 100,
    offset: 95,
    prelude: 0,
    coldBoots: expect.toBeArrayOfSize(1),
    resume: { kind: 'exact' },
  });

  expect(tail).toBe('tail!');
  expect(exit).toStrictEqual({ code: 0, signal: null, offset: 100 });
});

test('#openAttach rejects a session that is not there as a NoSessionError without data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openAttach('dev', 'gone');

  expect(handle.exit).rejects.toBeInstanceOf(NoSessionError);
  expect(handle.exit).rejects.toMatchObject({ code: 'NO_SESSION', data: undefined });
});

test('#openAttach rejects a session that ended as a NoSessionError with its data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openAttach('dev', 'ended');

  expect(handle.exit).rejects.toBeInstanceOf(NoSessionError);

  expect(handle.exit).rejects.toMatchObject({
    data: {
      bootId: STUB_BOOT_ID,
      coldBoots: [{ cause: expect.toBeString() }],
      previous: { executionGeneration: STUB_GENERATION, end: 100, exitCode: 0 },
    },
  });
});

test('#openAttach rejects an attach without a wake to a sleeping imp as an InvalidStateError', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  await ctx.client.imps.sleep({ name: 'dev' });

  const handle = await ctx.client.openAttach('dev', 'main', { wake: false });

  expect(handle.exit).rejects.toBeInstanceOf(InvalidStateError);

  expect(handle.exit).rejects.toMatchObject({
    data: { state: 'sleeping', allowed: ['running'], coldBoots: expect.toBeArray() },
  });
});

test('#openAttach rejects a resume past the end as an InvalidResumeError with its data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await ctx.client.imps.create({ name: 'dev' });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, ctx.agent.readFrame, {
    stack: ctx.stack,
  });

  const resumeFrom = { executionGeneration: STUB_GENERATION, offset: 101 };

  const handle = await ctx.client.openAttach('dev', 'main', { resumeFrom });

  expect(handle.exit).rejects.toBeInstanceOf(InvalidResumeError);
  expect(handle.exit).rejects.toMatchObject({ data: { end: 100, bufferStart: 0 } });
});
