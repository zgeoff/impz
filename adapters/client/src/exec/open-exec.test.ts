import { expect, onTestFinished, test } from 'bun:test';
import { decodeJsonPayload } from '@impz/agent-protocol';
import { CONSOLE_SHELL } from '@impz/api';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { network } from '@impz/shared/test-utils/network';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createStubShell } from '@impz/testing/stand-in/vm/create-stub-shell';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { ORPCError } from '@orpc/client';
import { waitFor } from '@zgeoff/testing';
import { http } from 'msw';
import invariant from 'tiny-invariant';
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
  const shell = createStubShell({ wait: () => Promise.withResolvers<void>().promise });

  const harness = await startTestImpd(stack, { rootToken, guest: { exec: shell.exec } });

  const impd = harness.impd;

  network.use(http.all('http://impd.test/*', (info) => impd.api.app.handle(info.request)));

  const url = harness.url;
  const client = createImpClient({ url, token: rootToken });

  return {
    stack,
    dataDir: harness.dataDir,
    createTestImage: harness.createTestImage,
    fake: harness.fake,
    impd,
    url,
    client,
    shell,
    rootToken,
  };
}

test('#runCommand collects both streams and the exit code', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.client.run('dev', ['fail']);

  expect(result).toStrictEqual({
    code: 3,
    signal: null,
    stdout: new TextEncoder().encode('partial'),
    stderr: new TextEncoder().encode('boom'),
  });
});

test('#runCommand sends its stdin and closes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.client.run('dev', ['cat'], { stdin: 'hello', cwd: '/srv' });

  expect(new TextDecoder().decode(result.stdout)).toBe('hello');
  expect(ctx.shell.input).toStrictEqual(['hello']);
  expect(ctx.shell.requests).toMatchObject([{ argv: ['cat'], tty: false, cwd: '/srv' }]);
});

test('#runCommand drains both streams at once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    exec: (run) => {
      for (let sent = 0; sent < 512 * 1024; sent += 16_384) {
        run.stdout.write(new Uint8Array(16_384).fill(111));
        run.stderr.write(new Uint8Array(16_384).fill(101));
      }

      return { code: 0 };
    },
    stack: ctx.stack,
  });

  const result = await ctx.client.run('dev', ['big']);

  expect(result.stdout).toStrictEqual(new Uint8Array(512 * 1024).fill(111));
  expect(result.stderr).toStrictEqual(new Uint8Array(512 * 1024).fill(101));
});

test('#runCommand returns the exit and output of a command that exits as it starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const result = await ctx.client.run('dev', ['fail'], { stdin: 'unread' });

  expect(result).toStrictEqual({
    code: 3,
    signal: null,
    stdout: new TextEncoder().encode('partial'),
    stderr: new TextEncoder().encode('boom'),
  });
});

test('#runCommand rejects with the agent code of a command that cannot start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  guest.failOp('exec', { code: 'EXEC_FAILED', message: 'no such file' });

  const running = ctx.client.run('dev', ['nope']);

  await expect(running).rejects.toBeInstanceOf(ExecError);
  await expect(running).rejects.toMatchObject({ code: 'EXEC_FAILED' });
});

test('#runCommand rejects with NOT_FOUND for an imp that does not exist', async () => {
  const ctx = await setupTest();

  const running = ctx.client.run('ghost', ['cat']);

  await expect(running).rejects.toBeInstanceOf(ORPCError);
  await expect(running).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#openExec streams stdout as the command writes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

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

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);

  await handle.started;

  handle.sendSignal('SIGTERM');

  const exit = await handle.exit;

  expect(ctx.shell.signals).toStrictEqual(['sleepy:15']);
  expect(exit).toStrictEqual({ code: null, signal: 'SIGTERM' });
});

test('#openExec rejects with RESTARTING when impd closes the session for a restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  await expect(handle.exit).rejects.toMatchObject({ code: 'RESTARTING' });
});

test('#openExec ends the session and its streams on close', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);

  await handle.started;

  handle.close();

  const rest = await handle.stdout.getReader().read();

  await expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });

  expect(rest.done).toBeTrue();
});

test('#openExec ends the session on an abort once the command runs', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const abort = new AbortController();

  const handle = await ctx.client.openExec('dev', ['sleepy'], { signal: abort.signal });

  await handle.started;

  abort.abort();

  await expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec rejects with an AbortError for an abort during the connect', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const abort = new AbortController();

  const handle = await ctx.client.openExec('dev', ['sleepy'], { signal: abort.signal });

  abort.abort();

  const rest = await handle.stdout.getReader().read();

  await expect(handle.started).rejects.toMatchObject({ name: 'AbortError' });
  await expect(handle.exit).rejects.toBe(Bun.peek(handle.started));

  expect(rest.done).toBeTrue();
});

test('#openExec rejects with the reason of an abort during the connect', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const abort = new AbortController();
  const reason = new Error('gave up');

  const handle = await ctx.client.openExec('dev', ['sleepy'], { signal: abort.signal });

  abort.abort(reason);

  await expect(handle.exit).rejects.toBe(reason);
});

test('#openExec ends a session whose unread output passes maxUnreadBytes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['flood', '524288'], {
    maxUnreadBytes: 64 * 1024,
  });

  await expect(handle.exit).rejects.toBeInstanceOf(ExecError);
  await expect(handle.exit).rejects.toMatchObject({ code: 'OUTPUT_OVERFLOW' });
});

test('#openExec stops the command after a break out of the output loop and a cancelled stderr', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['talk', '1']);

  const chunks: Uint8Array[] = [];

  for await (const chunk of handle.stdout) {
    chunks.push(chunk);
    break;
  }

  await handle.stderr.cancel();

  await waitFor(() => {
    expect(ctx.shell.closed).toStrictEqual(['talk 1']);
  });

  expect(chunks).toStrictEqual([new TextEncoder().encode('first\n')]);

  await expect(handle.exit).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec answers started and exit with the same promise on every read', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['fail']);

  const reads = [handle.started, handle.started, handle.exit, handle.exit];

  await handle.exit;

  expect(reads[0]).toBe(reads[1]);
  expect(reads[2]).toBe(reads[3]);
});

test('#openExec rejects a write after the exit with CLOSED', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['fail']);

  await handle.exit;

  await expect(handle.write('late')).rejects.toMatchObject({ code: 'CLOSED' });
});

test('#openExec does nothing when closing the stdin of a command that already exited', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['fail']);

  await handle.exit;

  await expect(handle.closeStdin()).resolves.toBeUndefined();
});

test('#openExec rejects a write after the session failed with why it failed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  await handle.exit.catch(() => null);

  await expect(handle.write('late')).rejects.toMatchObject({ code: 'RESTARTING' });
});

test('#openExec resolves a close of the stdin after the session failed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);

  await handle.started;

  ctx.impd.api.closeExecSessions();

  await handle.exit.catch(() => null);

  await expect(handle.closeStdin()).resolves.toBeUndefined();
});

test('#openExec passes a kill grace to the agent and reports that it kills the group', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy'], { killGraceMs: 2000 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeTrue();
  expect(ctx.shell.requests).toMatchObject([{ argv: ['sleepy'], killGraceMs: 2000 }]);
});

test('#openExec reports no group kill from an agent from before it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    lacksKillGrace: true,
    stack: ctx.stack,
  });

  const handle = await ctx.client.openExec('dev', ['sleepy'], { killGraceMs: 2000 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeFalse();
});

test('#openExec reports no group kill without a kill grace', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy']);
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started.groupKill).toBeFalse();
});

test("#openExec starts a command that requires the broker with the broker's variables", async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const handle = await ctx.client.openExec('dev', ['fail'], { require: ['broker'] });

  await handle.exit;

  expect(ctx.shell.requests).toMatchObject([
    {
      argv: ['fail'],
      env: expect.objectContaining({ HTTPS_PROXY: expect.stringMatching(/^http:\/\//u) }),
    },
  ]);
});

test('#openExec starts nothing that requires anything on an impd without execRequire', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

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

  const handle = await client.openExec('dev', ['sleepy'], { require: ['broker'] });

  await expect(handle.exit).rejects.toBeInstanceOf(ExecError);

  await expect(handle.exit).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'impd_outdated' },
  });

  expect(ctx.shell.requests).toStrictEqual([]);
});

test('#openExec starts nothing that drops CAP_SYS_ADMIN on an impd without execDropSysAdmin', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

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

  const handle = await client.openExec('dev', ['sleepy'], { dropSysAdmin: true });

  await expect(handle.exit).rejects.toMatchObject({
    code: 'PRECONDITION_FAILED',
    data: { reason: 'impd_outdated' },
  });

  expect(ctx.shell.requests).toStrictEqual([]);
});

test('#openExec hands a start that drops CAP_SYS_ADMIN to impd, which refuses an older agent', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  await createReadyImp(ctx.client, { name: 'dev' });

  const handle = await ctx.client.openExec('dev', ['sleepy'], { dropSysAdmin: true });

  await expect(handle.exit).rejects.toMatchObject({ code: 'AGENT_OUTDATED' });

  expect(ctx.shell.requests).toStrictEqual([]);
});

test('#openConsole opens a login shell with a tty, and sends ^C as a key', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const shell = await ctx.client.openConsole('dev', { cols: 100, rows: 30 });

  await shell.started;

  shell.resize(120, 40);
  shell.sendSignal('SIGINT');

  const exit = await shell.exit;

  expect(ctx.shell.requests).toMatchObject([
    {
      argv: ['/bin/sh', '-c', CONSOLE_SHELL],
      tty: true,
      env: { TERM: 'xterm-256color' },
      size: { cols: 100, rows: 30 },
    },
  ]);

  expect(ctx.shell.input).toStrictEqual(['resize:120x40', '\u0003']);
  expect(exit).toStrictEqual({ code: null, signal: 'SIGINT' });
});

test('#openConsole starts the session it names and reports it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    lacksOffsets: true,
    stack: ctx.stack,
  });

  const handle = await ctx.client.openConsole('dev', { session: 'main', cols: 100, rows: 30 });
  const started = await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(started).toStrictEqual({
    pid: 101,
    session: 'main',
    created: true,
    groupKill: false,
    output: { continuity: 'none' },
  });

  expect(guest.readExecs()).toMatchObject([{ tty: true, session: 'main', cols: 100, rows: 30 }]);
});

test('#openConsole asks impd for a log of the session it starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  const handle = await ctx.client.openConsole('dev', { session: 'main', log: true });

  await handle.started;

  handle.close();

  await handle.exit.catch(() => null);

  expect(guest.readExecs()).toMatchObject([{ session: 'main', log: true }]);
});

test('#openAttach streams the replay and rejects with DETACHED on a takeover', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  const console = await ctx.client.openConsole('dev', { session: 'main' });

  await console.started;

  guest.writeOutput('main', 'replay');

  const handle = await ctx.client.openAttach('dev', 'main', { cols: 80, rows: 24 });
  const first = await handle.stdout.getReader().read();
  const taker = await ctx.client.openAttach('dev', 'main');

  await taker.started;

  expect(first.value).toStrictEqual(new TextEncoder().encode('replay'));

  expect(guest.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    expect.toContainEntry(['op', 'exec']),
    { op: 'session.attach', session: 'main', cols: 80, rows: 24 },
    { op: 'session.attach', session: 'main' },
  ]);

  await expect(handle.exit).rejects.toBeInstanceOf(ExecError);

  await expect(handle.exit).rejects.toMatchObject({
    code: 'DETACHED',
    data: { reason: 'taken_over' },
  });
});

test('#openAttach resumes at its place in the output and gives the offset at the exit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  const console = await ctx.client.openConsole('dev', { session: 'counted' });

  await console.started;

  guest.writeOutput('counted', `${'x'.repeat(95)}tail!`);

  const session = guest.readSession('counted');

  invariant(session !== undefined);

  const generation = session.generation;
  const resumeFrom = { executionGeneration: generation, offset: 95 };

  const handle = await ctx.client.openAttach('dev', 'counted', { resumeFrom });
  const started = await handle.started;

  guest.exitProgram('counted', { code: 0 });

  const tail = await new Response(handle.stdout).text();

  const exit = await handle.exit;

  expect(guest.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    expect.toContainEntry(['op', 'exec']),
    {
      op: 'session.attach',
      session: 'counted',
      resume_from: { execution_generation: generation, offset: 95 },
    },
  ]);

  expect(started.output).toStrictEqual({
    continuity: 'offsets',
    bootID: guest.readBootId(),
    executionGeneration: generation,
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

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  // an agent from before the cold boots refuses with no data
  guest.failOp('session.attach', { code: 'NO_SESSION', message: 'no session "gone"' });

  const handle = await ctx.client.openAttach('dev', 'gone');

  await expect(handle.exit).rejects.toBeInstanceOf(NoSessionError);
  await expect(handle.exit).rejects.toMatchObject({ code: 'NO_SESSION', data: undefined });
});

test('#openAttach rejects a session that ended as a NoSessionError with its data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  const console = await ctx.client.openConsole('dev', { session: 'ended' });

  await console.started;

  const generation = guest.readSession('ended')?.generation;

  guest.writeOutput('ended', 'x'.repeat(100));
  guest.exitProgram('ended', { code: 0 });

  await console.exit;

  const handle = await ctx.client.openAttach('dev', 'ended');

  await expect(handle.exit).rejects.toBeInstanceOf(NoSessionError);

  await expect(handle.exit).rejects.toMatchObject({
    data: {
      bootID: guest.readBootId(),
      coldBoots: [{ cause: expect.toBeString() }],
      previous: { executionGeneration: generation, end: 100, exitCode: 0 },
    },
  });
});

test('#openAttach rejects an attach without a wake to a sleeping imp as an InvalidStateError', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev', waitSeconds: 25 });

  const handle = await ctx.client.openAttach('dev', 'main', { wake: false });

  await expect(handle.exit).rejects.toBeInstanceOf(InvalidStateError);

  await expect(handle.exit).rejects.toMatchObject({
    data: { state: 'sleeping', allowed: ['running'], coldBoots: expect.toBeArray() },
  });
});

test('#openAttach rejects a resume past the end as an InvalidResumeError with its data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, dev.id).vsockSocket, {
    stack: ctx.stack,
  });

  const console = await ctx.client.openConsole('dev', { session: 'main' });

  await console.started;

  guest.writeOutput('main', 'x'.repeat(100));

  const session = guest.readSession('main');

  invariant(session !== undefined);

  const generation = session.generation;
  const resumeFrom = { executionGeneration: generation, offset: 101 };

  const handle = await ctx.client.openAttach('dev', 'main', { resumeFrom });

  await expect(handle.exit).rejects.toBeInstanceOf(InvalidResumeError);
  await expect(handle.exit).rejects.toMatchObject({ data: { end: 100, bufferStart: 0 } });
});
