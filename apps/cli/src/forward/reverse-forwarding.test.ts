import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { faker } from '@faker-js/faker';
import { FRAME_TYPES, decodeJsonPayload } from '@impz/agent-protocol';
import type { ImpState } from '@impz/api';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { RefusedError } from '../cli/refused-error';
import { createImpClient } from '../config/create-imp-client';
import { parseReverse } from '../parse/parse-reverse';
import { buildStubListenAgent } from '../test-utils/build-stub-listen-agent';
import { buildStubWait } from '../test-utils/build-stub-wait';
import { startReverseForward } from './reverse-forwarding';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken, guest: {} });

  const url = harness.url;

  return {
    createTestImage: harness.createTestImage,
    startGuest: harness.startGuest,
    fake: harness.fake,
    stack,
    rootToken,
    dataDir: harness.dataDir,
    impd: harness.impd,
    url,
    client: createImpClient({ url, token: rootToken }),
  };
}

test('it relays a client in the imp to the local unix socket, both ways', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({
    listening: { path: '/run/imp/fwd1.sock' },
    clientSends: 'hello',
  });

  const guest = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    agent.readFrame,
    { stack: ctx.stack },
  );

  const directory = await mkdtemp(join(tmpdir(), 'reverse-local-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const app = createServer({ allowHalfOpen: true }, (socket) => {
    // the relay can drop the local client before this reply; without a
    // listener, the write's error fails the test run
    socket.on('error', () => {});

    socket.on('data', (chunk: Buffer) => {
      socket.end(chunk.toString().toUpperCase());
    });
  });

  ctx.stack.defer(() => {
    app.close();
  });

  app.listen(join(directory, 'app.sock'));

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse(`:${join(directory, 'app.sock')}`),
    { writeNotice: () => {} },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  await waitFor(() => {
    expect(guest.received).toPartiallyContain({ type: FRAME_TYPES.stdinEof });
  });

  const requests = guest.received
    .filter((frame) => frame.type === FRAME_TYPES.request)
    .map((frame) => decodeJsonPayload(frame));

  const sent = guest.received
    .filter((frame) => frame.type === FRAME_TYPES.stdin)
    .map((frame) => new TextDecoder().decode(frame.payload))
    .join('');

  expect(forwarding.listening).toStrictEqual({ path: '/run/imp/fwd1.sock', port: null });

  expect(requests).toStrictEqual([
    { op: 'listen', network: 'unix', address: '' },
    { op: 'agent.accept', listener: 'fwd1', connection: 1 },
  ]);

  expect(sent).toBe('HELLO');
});

test('it rejects a listen the agent refuses, with the agent’s code', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  agent.refuseListens({
    code: 'BAD_REQUEST',
    message: 'the directory /nope does not exist in the imp',
  });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const starting = startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('/nope/app.sock:9000'),
    { writeNotice: () => {} },
  );

  await expect(starting).rejects.toThrowWithMessage(
    Error,
    'reverse forward to localhost:9000: BAD_REQUEST: the directory /nope does not exist in the imp',
  );
});

test('it rejects a forward whose tunnel cannot reach impd', async () => {
  const starting = startReverseForward(
    { url: 'http://127.0.0.1:1', token: 'imp-token', host: null },
    'box',
    parseReverse('9000'),
    { writeNotice: () => {} },
  );

  await expect(starting).rejects.toThrowWithMessage(
    Error,
    'reverse forward to localhost:9000: could not reach impd',
  );
});

test('it fails the forward when the imp is destroyed while it waits for a wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const watched = mock<(state: ImpState) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    {
      writeNotice: () => {},
      wait: stub.wait,
      onWatchedState: watched,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  listen.end();

  await waitFor(() => {
    expect(watched).toHaveBeenCalled();
  });

  await ctx.client.imps.remove({ name: 'box' });

  const failure = await forwarding.failed;

  expect(failure).toStrictEqual(new RefusedError('NOT_FOUND', 'box was destroyed'));
});

test('it fails the forward when the imp is already gone as the wait for a wake starts', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const stub = buildStubWait();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    { writeNotice: () => {}, wait: stub.wait },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  // impd closes every tunnel as it restarts
  ctx.impd.api.closeExecSessions();

  await waitFor(() => {
    expect(stub.calls).toHaveLength(1);
  });

  await ctx.client.imps.remove({ name: 'box', waitSeconds: 25 });

  const [retry] = stub.calls;

  invariant(retry);

  retry.release();

  const failure = await forwarding.failed;

  expect(failure).toStrictEqual(new RefusedError('NOT_FOUND', 'box was destroyed'));
});

test('it fails the forward with impd’s refusal of the state watch once its token is gone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });
  const made = await ctx.client.tokens.create({ name: 'runner', scope: 'exec' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const writeNotice = mock<(text: string) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: made.secret, host: null },
    'box',
    parseReverse('9000'),
    { writeNotice, wait: stub.wait },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  // impd closes the removed token's tunnel, and refuses its watch after the
  // retry time
  await ctx.client.tokens.remove({ name: 'runner' });

  await waitFor(() => {
    expect(stub.calls).toHaveLength(1);
  });

  const [retry] = stub.calls;

  invariant(retry);

  retry.release();

  const failure = await forwarding.failed;

  expect(writeNotice).toHaveBeenCalledExactlyOnceWith(
    'reverse forward to localhost:9000: impd closed it (code 1008); listening again once box runs',
  );

  expect(failure).toMatchObject({ code: 'UNAUTHORIZED', cause: { response: { status: 401 } } });
});

test('it waits for an imp that slept to wake before it listens again after a loss', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const watched = mock<(state: ImpState) => void>();
  const writeNotice = mock<(text: string) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000:8080'),
    {
      writeNotice,
      wait: stub.wait,
      onWatchedState: watched,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  listen.end();

  await waitFor(() => {
    expect(watched).toHaveBeenCalledExactlyOnceWith('sleeping');
  });

  const listensWhileAsleep = agent.listens.length;

  await ctx.client.imps.start({ name: 'box', waitSeconds: 25 });

  await waitFor(() => {
    expect(writeNotice).toHaveBeenCalledTimes(2);
  });

  expect(listensWhileAsleep).toBe(1);

  expect(writeNotice.mock.calls).toStrictEqual([
    [
      'reverse forward to localhost:8080: its listener in the imp ended; listening again once box runs',
    ],
    ['forwarding box:9000 -> localhost:8080 again'],
  ]);
});

test('it listens again once the grace passes on an imp that stayed running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const watched = mock<(state: ImpState) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    {
      writeNotice: () => {},
      wait: stub.wait,
      onWatchedState: watched,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  listen.end();

  await waitFor(() => {
    expect(watched).toHaveBeenCalled();
  });

  const [grace] = stub.calls;

  invariant(grace);

  grace.release();

  await waitFor(() => {
    expect(agent.listens).toHaveLength(2);
  });

  expect(grace.durationMs).toBe(30_000);
});

test('it fails the forward for good when the agent refuses the listen after a loss', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const watched = mock<(state: ImpState) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    {
      writeNotice: () => {},
      wait: stub.wait,
      onWatchedState: watched,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  agent.refuseListens({ code: 'LISTEN_FAILED', message: 'port 9000 is in use in the imp' });
  listen.end();

  await waitFor(() => {
    expect(watched).toHaveBeenCalled();
  });

  const [grace] = stub.calls;

  invariant(grace);

  grace.release();

  const failure = await forwarding.failed;

  expect(failure).toStrictEqual(
    new RefusedError(
      'FORWARD_FAILED',
      'reverse forward to localhost:9000: LISTEN_FAILED: port 9000 is in use in the imp',
    ),
  );
});

test('it ends the wait for a wake when the forward stops', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const watched = mock<(state: ImpState) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    {
      writeNotice: () => {},
      wait: stub.wait,
      onWatchedState: watched,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  listen.end();

  await waitFor(() => {
    expect(watched).toHaveBeenCalled();
  });

  forwarding.stop();

  // impd sends each change to every stream, so a second stream sees the wake
  // the stopped forward's stream would have
  const reading = new AbortController();

  ctx.stack.defer(() => {
    reading.abort();
  });

  const snapshot = await ctx.client.events.snapshot();
  const events = await ctx.client.events.stream(snapshot.position, { signal: reading.signal });

  const reader = events[Symbol.asyncIterator]();
  const seen: unknown[] = [];

  await ctx.client.imps.start({ name: 'box', waitSeconds: 25 });

  await waitFor(async () => {
    const next = await reader.next();

    seen.push(next.value);

    expect(seen).toPartiallyContain({
      ev: 'ImpChanged',
      imp: expect.objectContaining({ state: 'running' }),
    });
  });

  const [grace] = stub.calls;

  invariant(grace);

  expect(grace.signal.aborted).toBe(true);
  expect(watched).not.toHaveBeenCalledWith('running');
  expect(agent.listens).toHaveLength(1);
});

test('it fails the forward when the imp’s state watch ends while it waits', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    {
      writeNotice: () => {},

      // impd's own stream opens again when it ends, so only an injected watch
      // can end
      watchImp: () => Promise.resolve(),
      wait: buildStubWait().wait,
    },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  const [listen] = agent.listens;

  invariant(listen);

  listen.end();

  const failure = await forwarding.failed;

  expect(failure).toStrictEqual(new Error('the event stream ended'));
});

test('it listens again after the retry time when impd closes the tunnel to restart', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.18.0';

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const agent = buildStubListenAgent({ listening: { port: 9000 } });

  await startStubAgent(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, agent.readFrame, {
    stack: ctx.stack,
  });

  const stub = buildStubWait();
  const writeNotice = mock<(text: string) => void>();

  const forwarding = await startReverseForward(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    parseReverse('9000'),
    { writeNotice, wait: stub.wait },
  );

  ctx.stack.defer(() => {
    forwarding.stop();
  });

  // impd closes every tunnel as it restarts
  ctx.impd.api.closeExecSessions();

  await waitFor(() => {
    expect(stub.calls).toHaveLength(1);
  });

  const [retry] = stub.calls;

  invariant(retry);

  retry.release();

  await waitFor(() => {
    expect(writeNotice).toHaveBeenCalledTimes(2);
  });

  expect(retry.durationMs).toBe(2000);

  expect(writeNotice.mock.calls).toStrictEqual([
    [
      'reverse forward to localhost:9000: impd closed it (code 1012); listening again once box runs',
    ],
    ['forwarding box:9000 -> localhost:9000 again'],
  ]);
});

test.each([{ target: '/tmp/app.sock' }, { target: 9021 }])(
  'it listens again at $target after wake without waking the imp itself',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

    const laptop = createServer((socket) => {
      // the relay can drop the local client before this reply; without a
      // listener, the write's error fails the test run
      socket.on('error', () => {});
      socket.end('from the laptop');
    });

    ctx.stack.defer(() => {
      laptop.close();
    });

    await new Promise<void>((resolve) => {
      laptop.listen(0, '127.0.0.1', resolve);
    });

    const address = laptop.address();

    invariant(address !== null && typeof address === 'object');

    const local = `localhost:${String(address.port)}`;
    const stub = buildStubWait();
    const watched = mock<(state: ImpState) => void>();
    const writeNotice = mock<(text: string) => void>();

    const forwarding = await startReverseForward(
      { url: ctx.url, token: ctx.rootToken, host: null },
      'box',
      parseReverse(`${String(row.target)}:${String(address.port)}`),
      { writeNotice, wait: stub.wait, onWatchedState: watched },
    );

    ctx.stack.defer(() => {
      forwarding.stop();
    });

    const slept = await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

    await waitFor(() => {
      expect(watched).toHaveBeenCalledWith('sleeping');
    });

    const waiting = await ctx.client.imps.get({ name: 'box' });

    await ctx.client.imps.start({ name: 'box', waitSeconds: 25 });

    await waitFor(() => {
      expect(writeNotice).toHaveBeenLastCalledWith(
        `forwarding box:${String(row.target)} -> ${local} again`,
      );
    });

    const guest = await ctx.startGuest('box');
    const stream = await guest.connect(row.target);
    const reply = await text(stream);

    expect(waiting.state).toBe('sleeping');
    expect(waiting.resources?.wakeCount).toBe(slept.result?.resources?.wakeCount);
    expect(writeNotice).toHaveBeenCalledTimes(2);
    expect(reply).toBe('from the laptop');
  },
);
