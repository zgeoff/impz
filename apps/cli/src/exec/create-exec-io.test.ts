import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { faker } from '@faker-js/faker';
import { RequestSchema, decodeJsonPayload, encodeAgentMessage } from '@impz/agent-protocol';
import { EXEC_CHANNELS } from '@impz/api';
import { createImpClient } from '@impz/client';
import { buildStubExecPeer } from '@impz/client/test-utils/build-stub-exec-peer';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import type { TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runLocalCommand } from '@impz/testing/stand-in/run-local-command';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { ignoreRejection, isOneOf, systemClock, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { readProcessIO } from '../cli/command-io';
import { buildStubCongestedSocket } from '../test-utils/build-stub-congested-socket';
import { buildStubTerminal } from '../test-utils/build-stub-terminal';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startCli } from '../test-utils/start-cli';
import { startStubPrefixProxy } from '../test-utils/start-stub-prefix-proxy';
import { createExecIO, runExec } from './create-exec-io';
import type { ExecIo } from './create-exec-io';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  // a test sets what the program in each session does
  const guest: { exec: TestExecHandler } = { exec: () => ({ code: 0 }) };

  onTestFinished(() => stack.disposeAsync());

  // a run from a terminal would send the size of that terminal with each session
  const isTTY = process.stdout.isTTY;

  process.stdout.isTTY = false;

  onTestFinished(() => {
    process.stdout.isTTY = isTTY;
  });

  const rootToken = faker.string.alphanumeric(32);
  const requests: unknown[] = [];

  const harness = await startTestImpd(stack, {
    onGuestRequest: (request) => {
      if (isOneOf(request.op, ['exec', 'exec.outer', 'session.attach', 'activity'])) {
        requests.push(encodeAgentMessage(RequestSchema, request));
      }
    },
    rootToken,
    guest: { exec: (run) => guest.exec(run) },
  });

  const port = harness.config.apiPort;
  const url = harness.url;

  const stdin = new PassThrough();

  const output: string[] = [];
  const errors: string[] = [];

  const io: ExecIo = {
    now: () => 0,
    wait: systemClock.sleep,
    env: { IMP_URL: url, IMP_TOKEN: rootToken },
    stdin,
    writeOutput: (fd, data) => {
      output.push(`${String(fd)}:${new TextDecoder().decode(data)}`);
    },
    printError: (line) => {
      errors.push(line);
    },
  };

  return {
    stack,
    requests,
    guest,
    rootToken,
    dataDir: harness.dataDir,
    db: harness.db,
    impd: harness.impd,
    fake: harness.fake,
    config: harness.config,
    advance: harness.advance,
    createTestImage: harness.createTestImage,
    client: createImpClient({ url, token: rootToken }),
    url,
    port,
    io,
    stdin,
    output,
    errors,
  };
}

test('it streams output and stdin and exits with the command’s code', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed = Promise.withResolvers<string>();

  ctx.guest.exec = async (run) => {
    run.stdout.write('out');
    run.stderr.write('err');

    const text = await new Response(run.stdin).text();

    typed.resolve(text);

    return { code: 3 };
  };

  ctx.stdin.end('typed');

  const code = await runExec({ host: null, name: 'box', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(3);
  expect(ctx.output).toStrictEqual(['1:out', '2:err']);
  expect(ctx.requests).toStrictEqual([{ op: 'exec', argv: ['cmd'], tty: false }]);

  await expect(typed.promise).resolves.toBe('typed');
});

test('it runs an exec in the agent, outside the container, when asked for outer', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const code = await runExec(
    { host: null, name: 'box', argv: ['ls', '/user'], tty: false, outer: true },
    ctx.io,
  );

  const [request] = ctx.requests;

  expect(code).toBe(0);

  expect(request).toStrictEqual({
    op: 'exec.outer',
    argv: ['ls', '/user'],
    tty: false,
  });
});

test('it names the cause and runs nothing when impd refuses a required broker', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false, require: ['broker'] },
    ctx.io,
  );

  expect(code).toBe(1);

  expect(ctx.errors).toStrictEqual([
    expect.stringMatching(/^impz: BROKER_NOT_READY: the imp has no grant/u),
  ]);

  expect(ctx.requests).toBeEmpty();
});

test('it exits 1 from impz exec --require when impd cannot ensure the requirement, and runs nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const result: unknown = await runCLIInProcess({
    args: ['exec', 'box', '--require', 'broker', '--', 'cmd'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/^impz: BROKER_NOT_READY: the imp has no grant.*\n$/u),
    code: 1,
  });

  expect(ctx.requests).toBeEmpty();
});

test.each([
  ['SIGKILL', 9, 137],
  ['a numbered signal', 34, 162],
])('it exits 128 + n when %s ends the command', async (_name, signal, expected) => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = () => ({ code: 0, signal });

  const code = await runExec({ host: null, name: 'box', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(expected);
});

test.each([[null], ['SIGNOPE']])(
  'it exits 255 when impd faults with an exit of no code and the signal %p',
  async (signal) => {
    const peer = buildStubExecPeer((link, message) => {
      if (message.type === 'start') {
        link.send({ type: 'started', pid: 7 });
        link.send({ type: 'exit', code: null, signal });
      }
    });

    const errors: string[] = [];

    const code = await runExec(
      { host: null, name: 'box', argv: ['cmd'], tty: false },
      {
        now: () => 0,
        wait: systemClock.sleep,
        env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
        stdin: new PassThrough(),
        writeOutput: () => {},
        printError: (line) => {
          errors.push(line);
        },
        connect: peer.connect,
      },
    );

    expect(code).toBe(255);
    expect(errors).toStrictEqual(['impz: impd reported an exit with no code and no known signal']);
  },
);

test('it sends stdin once when impd faults by repeating started', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7 });
      link.send({ type: 'started', pid: 7 });
    }

    if (message.type === 'stdin_eof') {
      link.send({ type: 'exit', code: 0, signal: null });
    }
  });

  const stdin = new PassThrough();

  stdin.end('typed');

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin,
      writeOutput: () => {},
      printError: () => {},
      connect: peer.connect,
    },
  );

  expect(code).toBe(0);

  expect(peer.received).toStrictEqual([
    { type: 'start', name: 'box', argv: ['cmd'], tty: false },
    { type: 'stdin', text: 'typed', bytes: 5 },
    { type: 'stdin_eof' },
  ]);
});

test('it exits 255 for an IMP_URL that is not an http URL', async () => {
  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'localhost:7070', IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual(['impz: IMP_URL is not an http(s) URL: localhost:7070']);
});

test('it exits 127 when the command cannot start', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  guest.failOp('exec', { code: 'EXEC_FAILED', message: 'cmd: not found' });

  const code = await runExec({ host: null, name: 'box', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(127);
  expect(ctx.errors).toStrictEqual(['impz: EXEC_FAILED: cmd: not found']);
});

test('it exits 255 and names the refusal for an imp impd does not have', async () => {
  const ctx = await setupTest();
  const code = await runExec({ host: null, name: 'nope', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(255);
  expect(ctx.errors).toStrictEqual([expect.stringMatching(/^impz: NOT_FOUND: .*nope/u)]);
});

test('it explains INNER_DOWN and exits 255', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const guest = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    stack: ctx.stack,
  });

  guest.failOp('exec', { code: 'INNER_DOWN', message: 'the inner container is down' });

  const code = await runExec({ host: null, name: 'box', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(255);

  expect(ctx.errors).toStrictEqual([
    'impz: INNER_DOWN: the inner container is down (the container in the imp starts again on its own; impz stop and impz start, or impz checkpoints restore, bring it back)',
  ]);
});

test('it ends the session and closes the socket when impd faults with a frame on an unknown channel', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7 });
      link.sendFrame(9, 'x');
    }
  });

  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
      connect: peer.connect,
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual([expect.stringMatching(/^impz: bad message from impd: /u)]);

  await expect(peer.closed).toResolve();
});

test('it ends the session and closes the socket when impd faults with text that is not JSON', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7 });
      link.sendText('{not json');
    }
  });

  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
      connect: peer.connect,
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual([expect.stringMatching(/^impz: bad message from impd: /u)]);

  await expect(peer.closed).toResolve();
});

test('it ends the session and closes the socket when impd faults with a frame on the stdin channel', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7 });
      link.sendFrame(EXEC_CHANNELS.stdin, 'x');
    }
  });

  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
      connect: peer.connect,
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual([expect.stringMatching(/^impz: bad message from impd: /u)]);

  await expect(peer.closed).toResolve();
});

test('it exits 255 when the agent connection drops after started without an exit', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = (run) => {
    run.drop();

    return { code: 0 };
  };

  const code = await runExec({ host: null, name: 'box', argv: ['cmd'], tty: false }, ctx.io);

  expect(code).toBe(255);
  expect(ctx.errors).toStrictEqual(['impz: the agent connection closed before the process exited']);
});

test('it exits 255 and gives the reason when impd faults by closing after started without an exit', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7 });
      link.close(1011, 'agent gone');
    }
  });

  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
      connect: peer.connect,
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual(['impz: exec connection closed (agent gone)']);
});

test('it exits 255 with the token hint when impd rejects the token', async () => {
  const ctx = await setupTest();

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    { ...ctx.io, env: { IMP_URL: ctx.url, IMP_TOKEN: 'wrong-token' } },
  );

  expect(code).toBe(255);
  expect(ctx.errors).toStrictEqual([expect.stringMatching(/^impz: unauthorized: set IMP_TOKEN/u)]);
});

test('it exits 255 and names the address when nothing listens there', async () => {
  const port = claimFreePorts(1).take();
  const url = `http://127.0.0.1:${String(port)}`;
  const errors: string[] = [];

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      now: () => 0,
      wait: systemClock.sleep,
      env: { IMP_URL: url, IMP_TOKEN: 'root-token' },
      stdin: new PassThrough(),
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
    },
  );

  expect(code).toBe(255);
  expect(errors).toStrictEqual([`impz: cannot reach impd at ${url} (the connection failed)`]);
});

test('it keeps the IMP_URL path prefix of an impd behind a proxy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const proxy = startStubPrefixProxy(ctx.stack, { target: ctx.url, prefix: '/imp' });

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    { ...ctx.io, env: { IMP_URL: proxy.url, IMP_TOKEN: ctx.rootToken } },
  );

  expect(code).toBe(0);
  expect(proxy.paths).toStrictEqual(['/imp/exec']);
});

test('it exits 141 quietly and stops the command when its output goes away', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const stopped = Promise.withResolvers<void>();

  ctx.guest.exec = async (run) => {
    run.stdout.write('out');

    await once(run.closed, 'abort');

    stopped.resolve();

    return { code: 0 };
  };

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      ...ctx.io,
      writeOutput: () => {
        throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      },
    },
  );

  expect(code).toBe(141);
  expect(ctx.errors).toBeEmpty();

  await expect(stopped.promise).toResolve();
});

test('it exits 255 and names the failure when an output write fails other than by a closed pipe', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    run.stdout.write('out');

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const code = await runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      ...ctx.io,
      writeOutput: () => {
        throw Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' });
      },
    },
  );

  expect(code).toBe(255);
  expect(ctx.errors).toStrictEqual(['impz: write ENOSPC']);
});

// real impd sends detached only after started, and each started reopens the
// window to attach again, so only a stub peer can send a detached first
test('it exits 255 and says the connection was lost once the window to attach again is over, after impd sends a detached before started', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7, session: 'main', created: true });
    }

    link.send({ type: 'detached', reason: 'lost' });
  });

  const terminal = buildStubTerminal();
  const errors: string[] = [];

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    {
      now: () => 0,
      env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
      stdin: terminal.stdin,
      writeOutput: () => {},
      printError: (line) => {
        errors.push(line);
      },
      connect: peer.connect,
      isAttachedElsewhere: () => Promise.resolve(false),
      reattachWindowMs: 0,
      wait: () => Promise.resolve(),
    },
  );

  expect(code).toBe(255);
  expect(peer.received.map((message) => message.type)).toStrictEqual(['start', 'attach']);

  expect(errors).toStrictEqual([
    'impz: detached, the connection was lost: session main (impz sessions attach box main)',
  ]);
});

test('it pauses stdin while the socket buffers more than the high-water mark', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed: string[] = [];

  ctx.guest.exec = async (run) => {
    for await (const chunk of run.stdin) {
      typed.push(new TextDecoder().decode(chunk));
    }

    return { code: 0 };
  };

  const congested: { socket: ReturnType<typeof buildStubCongestedSocket> | null } = {
    socket: null,
  };

  ignoreRejection(
    runExec(
      { host: null, name: 'box', argv: ['cmd'], tty: false },
      {
        ...ctx.io,
        connect: (url, headers) => {
          const stub = buildStubCongestedSocket(new WebSocket(url, { headers: { ...headers } }));

          // the CLI is still running when the test ends; its socket goes first
          ctx.stack.defer(() => {
            stub.socket.close();
          });

          congested.socket = stub;

          return stub.socket;
        },
      },
    ),
    'the run is still going when the test ends',
  );

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(1);
  });

  invariant(congested.socket);

  congested.socket.queued.bytes = 2 * 1_048_576;

  ctx.stdin.write('first');

  await waitFor(() => {
    expect(typed).toStrictEqual(['first']);
  });

  expect(ctx.stdin.isPaused()).toBeTrue();
});

test('it resumes stdin once the socket buffer drains', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed: string[] = [];

  ctx.guest.exec = async (run) => {
    for await (const chunk of run.stdin) {
      typed.push(new TextDecoder().decode(chunk));
    }

    return { code: 0 };
  };

  const congested: { socket: ReturnType<typeof buildStubCongestedSocket> | null } = {
    socket: null,
  };

  const exiting = runExec(
    { host: null, name: 'box', argv: ['cmd'], tty: false },
    {
      ...ctx.io,
      connect: (url, headers) => {
        const stub = buildStubCongestedSocket(new WebSocket(url, { headers: { ...headers } }));

        congested.socket = stub;

        return stub.socket;
      },
    },
  );

  await waitFor(() => {
    expect(ctx.requests).toHaveLength(1);
  });

  invariant(congested.socket);

  congested.socket.queued.bytes = 2 * 1_048_576;

  ctx.stdin.write('first');

  await waitFor(() => {
    expect(ctx.stdin.isPaused()).toBeTrue();
  });

  congested.socket.queued.bytes = 0;

  ctx.stdin.end('second');

  const code = await exiting;

  expect(code).toBe(0);
  expect(typed).toStrictEqual(['first', 'second']);
});

test('it starts a named session and detaches on the detach key without a signal', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed: string[] = [];
  const signals: number[] = [];

  ctx.guest.exec = async (run) => {
    run.onSignal((signal) => {
      signals.push(signal);
    });

    for await (const chunk of run.stdin) {
      typed.push(new TextDecoder().decode(chunk));
    }

    return { code: 0 };
  };

  const terminal = buildStubTerminal();

  terminal.stdin.write('ls\u001Dmore');

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  await waitFor(async () => {
    const sessions = await ctx.client.sessions.list({ name: 'box' });

    expect(sessions.map((session) => session.attached)).toStrictEqual([false]);
  });

  const [request] = ctx.requests;

  expect(code).toBe(0);
  expect(request).toStrictEqual({ op: 'exec', argv: ['sh'], tty: true, session: 'main' });
  expect({ typed, signals }).toStrictEqual({ typed: ['ls'], signals: [] });
  expect(terminal.modes).toStrictEqual([true, false]);
  expect(ctx.output.at(-1)).toStartWith('1:');
  expect(ctx.output.at(-1)).toInclude('\u001B[>4;0m');

  expect(ctx.errors).toStrictEqual([
    'impz: detached from session main (impz sessions attach box main)',
  ]);
});

test('it detaches on the detach key in its kitty form', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed: string[] = [];
  const signals: number[] = [];

  ctx.guest.exec = async (run) => {
    run.onSignal((signal) => {
      signals.push(signal);
    });

    for await (const chunk of run.stdin) {
      typed.push(new TextDecoder().decode(chunk));
    }

    return { code: 0 };
  };

  const terminal = buildStubTerminal();

  terminal.stdin.write('ls\u001B[93;5umore');

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  await waitFor(async () => {
    const sessions = await ctx.client.sessions.list({ name: 'box' });

    expect(sessions.map((session) => session.attached)).toStrictEqual([false]);
  });

  expect(code).toBe(0);
  expect({ typed, signals }).toStrictEqual({ typed: ['ls'], signals: [] });
});

test('it clears the screen before the replay of a session it attaches to', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = (run) => {
    run.stdout.write('replay');
    run.drop();

    return { code: 0 };
  };

  const first = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await toSettledResult(first.exit);

  const terminal = buildStubTerminal();

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: [],
      tty: true,
      session: { name: 'main', attachOnly: true, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  expect(code).toBe(0);
  expect(ctx.requests.at(-1)).toStrictEqual({ op: 'session.attach', session: 'main' });
  expect(ctx.output.slice(0, 2)).toStrictEqual(['1:\u001B[H\u001B[2J', '1:replay']);
});

test('it attaches again by itself when impd loses the agent connection of a session', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  // the exit stays with the session for the next client
  ctx.guest.exec = (run) => {
    run.drop();

    return { code: 4 };
  };

  const terminal = buildStubTerminal();

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => Promise.resolve() },
  );

  expect(code).toBe(4);

  expect(ctx.requests).toStrictEqual([
    { op: 'exec', argv: ['sh'], tty: true, session: 'main' },
    { op: 'activity' },
    { op: 'session.attach', session: 'main' },
  ]);

  expect(ctx.output.join('')).toInclude('lost the connection to session main; attaching again');
});

test('it attaches again by itself when the terminal fell behind', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  // the agent detaches a client that is more than 2 MiB behind
  ctx.guest.exec = (run) => {
    run.stdout.write('x'.repeat(2 * 1024 * 1024 + 1));

    return { code: 4 };
  };

  const terminal = buildStubTerminal();

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => Promise.resolve() },
  );

  expect(code).toBe(4);
  expect(ctx.output.join('')).toInclude('lost the connection to session main; attaching again');
});

test('it attaches again by itself when impd restarts under a session', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const finished = Promise.withResolvers<void>();

  ctx.guest.exec = async () => {
    await finished.promise;

    return { code: 4 };
  };

  const terminal = buildStubTerminal();

  const wait = (): Promise<void> => {
    ctx.impd.api.app.listen({ port: ctx.port, hostname: '127.0.0.1' });

    return Promise.resolve();
  };

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait },
  );

  await waitFor(() => {
    expect(terminal.modes).toStrictEqual([true]);
  });

  await ctx.impd.api.app.stop(true);

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('attached again to session main');
  });

  finished.resolve();

  const code = await exiting;

  expect(code).toBe(4);

  expect(ctx.requests).toStrictEqual([
    { op: 'exec', argv: ['sh'], tty: true, session: 'main' },
    { op: 'activity' },
    { op: 'session.attach', session: 'main' },
  ]);

  expect(ctx.output.join('')).toInclude('lost the connection to session main; attaching again');
});

test('it sends keys typed while it attaches again to the new session', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed = Promise.withResolvers<string>();

  ctx.guest.exec = async (run) => {
    run.drop();

    const input = await run.stdin.getReader().read();

    typed.resolve(new TextDecoder().decode(input.value));

    return { code: 0 };
  };

  const terminal = buildStubTerminal();
  const pause = Promise.withResolvers<void>();

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => pause.promise },
  );

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('attaching again');
  });

  terminal.stdin.write('typed');
  pause.resolve();

  const code = await exiting;

  expect(code).toBe(0);
  expect(ctx.output.join('')).toInclude('impz: attached again to session main');

  await expect(typed.promise).resolves.toBe('typed');
});

test.each([['\u001D'], ['\u001B[93;5u'], ['\u001B[27;5;93~']])(
  'it detaches on the detach key %p while it attaches again',
  async (key) => {
    const ctx = await setupTest();

    ctx.fake.agent.version = '0.18.0';

    const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

    await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

    await createImage(ctx.db, image);
    await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

    ctx.guest.exec = async (run) => {
      run.drop();

      await once(run.closed, 'abort');

      return { code: 0 };
    };

    const terminal = buildStubTerminal();

    const exiting = runExec(
      {
        host: null,
        name: 'box',
        argv: ['sh'],
        tty: true,
        session: { name: 'main', attachOnly: false, detachKey: 0x1d },
      },
      { ...ctx.io, stdin: terminal.stdin, wait: () => new Promise<void>(() => {}) },
    );

    await waitFor(() => {
      expect(ctx.output.join('')).toInclude('attaching again');
    });

    terminal.stdin.write(`typed${key}`);

    const code = await exiting;

    expect(code).toBe(0);

    expect(ctx.errors).toStrictEqual([
      'impz: detached from session main (impz sessions attach box main)',
    ]);
  },
);

test('it gives up with 130 on ctrl-c while it attaches again', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    run.drop();

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const terminal = buildStubTerminal();

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => new Promise<void>(() => {}) },
  );

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('attaching again');
  });

  terminal.stdin.write('\u0003');

  const code = await exiting;

  expect(code).toBe(130);
});

test('it exits 254 without attaching again once another client attached', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    run.drop();

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  // the other client attaches while the CLI waits to try again
  const attachOther = async (): Promise<void> => {
    const other = await ctx.client.openAttach('box', 'main');

    ctx.stack.defer(() => {
      other.close();
    });

    await other.started;
  };

  const terminal = buildStubTerminal();

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: attachOther },
  );

  expect(code).toBe(254);

  expect(ctx.requests).toStrictEqual([
    { op: 'exec', argv: ['sh'], tty: true, session: 'main' },
    { op: 'session.attach', session: 'main' },
    { op: 'activity' },
  ]);

  expect(ctx.errors).toStrictEqual([
    'impz: another client attached to session main (impz sessions attach box main)',
  ]);
});

test('it exits 254 without attaching again when another client takes the session over', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const terminal = buildStubTerminal();

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => Promise.resolve() },
  );

  await waitFor(() => {
    expect(terminal.modes).toStrictEqual([true]);
  });

  const other = await ctx.client.openAttach('box', 'main');

  ctx.stack.defer(() => {
    other.close();
  });

  const code = await exiting;

  expect(code).toBe(254);

  expect(ctx.requests).toStrictEqual([
    { op: 'exec', argv: ['sh'], tty: true, session: 'main' },
    { op: 'session.attach', session: 'main' },
  ]);

  expect(ctx.errors).toStrictEqual([
    'impz: another client attached to session main (impz sessions attach box main)',
  ]);
});

test('it doubles the pause before each try, up to 8 s, while impd stays down under a session', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const terminal = buildStubTerminal();
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const pauses: number[] = [];

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    {
      ...ctx.io,
      stdin: terminal.stdin,
      isAttachedElsewhere: () => Promise.resolve(false),
      reattachWindowMs: 20_000,
      now: () => clock.nowMs,
      wait: (durationMs) => {
        pauses.push(durationMs);

        clock.nowMs += durationMs;

        return Promise.resolve();
      },
    },
  );

  await waitFor(() => {
    expect(terminal.modes).toStrictEqual([true]);
  });

  await ctx.impd.api.app.stop(true);

  await exiting;

  expect(pauses).toStrictEqual([1000, 2000, 4000, 8000, 8000]);
  expect(ctx.requests).toHaveLength(1);
});

test('it fails with the last reason once the window to attach again is over, while impd stays down under a session', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const terminal = buildStubTerminal();
  const clock = { nowMs: Date.UTC(2026, 0, 1) };
  const errors: string[] = [];

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    {
      ...ctx.io,
      stdin: terminal.stdin,
      printError: (line) => {
        errors.push(line);
      },
      isAttachedElsewhere: () => Promise.resolve(false),
      reattachWindowMs: 1500,
      now: () => clock.nowMs,
      wait: (durationMs) => {
        clock.nowMs += durationMs;

        return Promise.resolve();
      },
    },
  );

  await waitFor(() => {
    expect(terminal.modes).toStrictEqual([true]);
  });

  await ctx.impd.api.app.stop(true);

  const code = await exiting;

  expect(code).toBe(255);
  expect(ctx.requests).toHaveLength(1);
  expect(errors).toStrictEqual([`impz: cannot reach impd at ${ctx.url} (the connection failed)`]);
});

test('it sends the detach key as input to a plain exec and never attaches it again', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const typed = Promise.withResolvers<string>();

  ctx.guest.exec = async (run) => {
    const input = await run.stdin.getReader().read();

    typed.resolve(new TextDecoder().decode(input.value));
    run.drop();

    return { code: 0 };
  };

  const terminal = buildStubTerminal();

  terminal.stdin.write('\u001D');

  const code = await runExec(
    { host: null, name: 'box', argv: ['sh'], tty: true },
    { ...ctx.io, stdin: terminal.stdin, wait: () => Promise.resolve() },
  );

  expect(code).toBe(255);
  expect(ctx.requests).toHaveLength(1);

  await expect(typed.promise).resolves.toBe('\u001D');
});

test('it ends the CLI at once on a signal before impd answers the start, without sending it', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });
  const agent = await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, () => {});

  const cli = startCli({
    args: ['exec', 'box', '--', 'sleep', '60'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  ctx.stack.defer(() => {
    cli.kill();
  });

  // a cold bun start on a loaded machine can take seconds
  await waitFor(
    () => {
      expect(agent.received).toHaveLength(1);
    },
    { timeoutMs: 20_000 },
  );

  cli.kill('SIGTERM');

  const code = await cli.exited;

  const [request] = agent.received;

  invariant(request);

  expect(code).toBe(143);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'exec',
    argv: ['sleep', '60'],
    tty: false,
  });

  expect(agent.received).toHaveLength(1);
});

test('it sends the first SIGINT to the command and ends the CLI on the second', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const started = Promise.withResolvers<void>();
  const signals: number[] = [];

  ctx.guest.exec = async (run) => {
    run.onSignal((signal) => {
      signals.push(signal);
    });

    // stdin is /dev/null, so its end follows started
    await new Response(run.stdin).text();

    started.resolve();

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  const cli = startCli({
    args: ['exec', 'box', '--', 'sleep', '60'],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  ctx.stack.defer(() => {
    cli.kill();
  });

  await started.promise;

  cli.kill('SIGINT');

  await waitFor(() => {
    expect(signals).toStrictEqual([2]);
  });

  cli.kill('SIGINT');

  const code = await cli.exited;

  expect(code).toBe(130);
  expect(signals).toStrictEqual([2]);
});

test('it takes the terminal out of raw mode when an output write calls process.exit', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  ctx.guest.exec = async (run) => {
    run.stdout.write('out');

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  // the terminal reset runs on process.exit, so the exec runs in a process of
  // its own
  const script = `
      import { runExec } from ${JSON.stringify(join(import.meta.dir, 'create-exec-io.ts'))};
      import { buildStubTerminal } from ${JSON.stringify(join(import.meta.dir, '..', 'test-utils', 'build-stub-terminal.ts'))};

      const terminal = buildStubTerminal();

      await runExec({ host: null, name: 'box', argv: ['sh'], tty: true }, {
        env: process.env,
        stdin: terminal.stdin,
        writeOutput: () => {
          console.error(JSON.stringify(terminal.modes));
          process.exit(3);
        },
      });
    `;

  // HOME is the test's temp dir, so the child never reads the developer's config
  const child = Bun.spawn(['bun', '-e', script], {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: ctx.dataDir,
      IMP_URL: ctx.url,
      IMP_TOKEN: ctx.rootToken,
    },
    stdin: 'ignore',
    stderr: 'pipe',
  });

  ctx.stack.defer(() => {
    child.kill();
  });

  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

  expect(code).toBe(3);
  expect(stderr).toBe('[true]\n[true,false]\n');
});

test('#createExecIO gives up on attaching again once the clock of the command io passes the window', async () => {
  const peer = buildStubExecPeer((link, message) => {
    if (message.type === 'start') {
      link.send({ type: 'started', pid: 7, session: 'main', created: true });
    }

    link.send({ type: 'detached', reason: 'lost' });
  });

  const clock = createFakeClock({ startMs: 5000 });
  const terminal = buildStubTerminal();
  const errors: string[] = [];

  const io: ExecIo = {
    ...createExecIO({ ...readProcessIO(clock), openStdin: () => terminal.stdin }),
    env: { IMP_URL: 'http://impd.test', IMP_TOKEN: 'root-token' },
    printError: (line) => {
      errors.push(line);
    },
    connect: peer.connect,
    isAttachedElsewhere: () => Promise.resolve(false),
    reattachWindowMs: 1500,
  };

  const sigintListenersBefore = process.listenerCount('SIGINT');
  const finished: { code: number | null } = { code: null };

  const exiting = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    io,
  );

  // the detach key ends a run that never gives up, so its signal handlers
  // can't reach a later test
  onTestFinished(() => {
    terminal.stdin.write(Uint8Array.of(0x1d));
  });

  ignoreRejection(
    (async () => {
      finished.code = await exiting;
    })(),
    'the test asserts on the code that the exit sets',
  );

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
  });

  clock.advance(1000);

  await waitFor(() => {
    expect({ delays: clock.delays, pending: clock.countPending() }).toStrictEqual({
      delays: [1000, 2000],
      pending: 1,
    });
  });

  clock.advance(2000);

  await waitFor(() => {
    expect(finished.code !== null || clock.countPending() === 1).toBeTrue();
  });

  expect({
    code: finished.code,
    delays: clock.delays,
    sent: peer.received.map((message) => message.type),
    sigintListeners: process.listenerCount('SIGINT'),
    errors,
  }).toStrictEqual({
    code: 255,
    delays: [1000, 2000],
    sent: ['start', 'attach', 'attach'],
    sigintListeners: sigintListenersBefore,
    errors: [
      'impz: detached, the connection was lost: session main (impz sessions attach box main)',
    ],
  });
});

test('it leaves the session running, detached and 80 by 24, when the detach key ends the terminal', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const terminal = buildStubTerminal();

  terminal.stdin.write('\u001D');

  const code = await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  const listed = await waitFor(async () => {
    const sessions = await ctx.client.sessions.list({ name: 'box' });

    expect(sessions.map((session) => session.attached)).toStrictEqual([false]);

    return sessions;
  });

  expect(code).toBe(0);

  expect(ctx.errors).toStrictEqual([
    'impz: detached from session main (impz sessions attach box main)',
  ]);

  expect(listed).toStrictEqual([
    {
      name: 'main',
      pid: expect.toBePositive(),
      argv: ['sh'],
      state: 'running',
      attached: false,
      cols: 80,
      rows: 24,
      startedAt: expect.toBeDate(),
      continuity: 'offsets',
      executionGeneration: expect.toBeString(),
      bootId: expect.toBeString(),
      end: 0,
      endObservedAt: expect.toBeDate(),
    },
  ]);
});

test('it lets the imp sleep when idle once the terminal has detached from a running session', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const terminal = buildStubTerminal();

  terminal.stdin.write('\u001D');

  await runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  // the detach reaches impd after the CLI has ended, and counts as activity when it does
  const imp = await waitFor(async () => {
    ctx.advance(ctx.config.idleTimeoutS * 1000);

    await ctx.impd.idle.runCheck();

    const found = await ctx.client.imps.get({ name: 'box' });

    expect(found.state).toBe('sleeping');

    return found;
  });

  expect(imp.sessions).toBe(1);
});

test('it wakes a sleeping imp to attach, and shows the output the session had', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    run.stdout.write('ripe plums: 42');

    await once(run.closed, 'abort');

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const main = await ctx.client.openExec('box', ['sh'], { tty: true, session: 'main' });

  await main.started;

  main.close();

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  const terminal = buildStubTerminal();

  const attaching = runExec(
    {
      host: null,
      name: 'box',
      argv: [],
      tty: true,
      session: { name: 'main', attachOnly: true, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin },
  );

  await waitFor(() => {
    expect(ctx.output).toStrictEqual(['1:\u001B[H\u001B[2J', '1:ripe plums: 42']);
  });

  terminal.stdin.write('\u001D');

  const code = await attaching;

  expect(code).toBe(0);
  expect(ctx.fake.wakes).toHaveLength(1);
});

test('it attaches again after the imp sleeps, and sends later keys to the same process', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    await run.stdin.pipeTo(
      new WritableStream({
        write: (bytes) => {
          run.stdout.write(`heard ${new TextDecoder().decode(bytes)}`);
        },
      }),
    );

    return { code: 0 };
  };

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const terminal = buildStubTerminal();

  const running = runExec(
    {
      host: null,
      name: 'box',
      argv: ['sh'],
      tty: true,
      session: { name: 'main', attachOnly: false, detachKey: 0x1d },
    },
    { ...ctx.io, stdin: terminal.stdin, wait: () => Promise.resolve() },
  );

  terminal.stdin.write('plum');

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('heard plum');
  });

  const before = await ctx.client.sessions.list({ name: 'box' });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('attached again to session main');
  });

  terminal.stdin.write('quince');

  await waitFor(() => {
    expect(ctx.output.join('')).toInclude('heard quince');
  });

  const after = await ctx.client.sessions.list({ name: 'box' });

  terminal.stdin.write('\u001D');

  const code = await running;

  expect(code).toBe(0);
  expect(ctx.output.join('')).toInclude('lost the connection to session main; attaching again');
  expect(after.map((session) => session.pid)).toStrictEqual(before.map((session) => session.pid));
});

test.each([
  {
    argv: ['wc', '-l'],
    stdin: 'record\n'.repeat(20_000),
    expected: { stdout: '20000\n', stderr: '', code: 0 },
  },
  {
    argv: ['sh', '-c', 'echo to-stderr >&2; exit 7'],
    stdin: '',
    expected: { stdout: '', stderr: 'to-stderr\n', code: 7 },
  },
  {
    argv: ['sh', '-c', 'kill -TERM $$'],
    stdin: '',
    expected: { stdout: '', stderr: '', code: 143 },
  },
])('it carries the streams and exit status of $argv through the guest', async (row) => {
  const ctx = await setupTest();

  ctx.guest.exec = runLocalCommand;

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const result = await runCLIInProcess({
    args: ['exec', 'box', '--', ...row.argv],
    stdin: row.stdin,
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  expect(result).toStrictEqual(row.expected);
});
