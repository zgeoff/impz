import { expect, mock, onTestFinished, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { faker } from '@faker-js/faker';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  decodeJsonPayload,
  encodeFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import {
  TUNNEL_CLOSE_LOST,
  TUNNEL_CLOSE_PROTOCOL,
  TUNNEL_CLOSE_RESTARTING,
  TUNNEL_MAX_FRAME_BYTES,
  TUNNEL_WINDOW_BYTES,
} from '@impz/api';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubDialHandler } from '@impz/testing/stand-in/vm/build-stub-dial-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts, readStreamUntil } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { createImpClient } from '../config/create-imp-client';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { sendLocalRequest } from '../test-utils/send-local-request';
import { startCli } from '../test-utils/start-cli';
import { startStubTunnelFaultProxy } from '../test-utils/start-stub-tunnel-fault-proxy';
import { formatTunnelClose, startProxy } from './proxy-options';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const greetings = new Map<number, string>();

  const harness = await startTestImpd(stack, {
    rootToken,
    guest: {
      dial: (dial) => {
        const stream = new PassThrough();

        stream.write(greetings.get(dial.port ?? 0) ?? '');

        return stream;
      },
    },
  });

  const server = harness.impd.app.server;

  invariant(server);

  const url = harness.url;

  return {
    stack,
    greetings,
    rootToken,
    dataDir: harness.dataDir,
    db: harness.db,
    createTestImage: harness.createTestImage,
    impd: harness.impd,
    fake: harness.fake,
    server,
    url,
    client: createImpClient({ url, token: rootToken }),
  };
}

test('#startProxy relays a half-closed request and its reply on both loopbacks', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    dial: buildStubDialHandler((asked) => `got ${asked}`),
    stack: ctx.stack,
  });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 5432 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const ipv4Reply = await sendLocalRequest('127.0.0.1', port, new TextEncoder().encode('hello'));
  const ipv6Reply = await sendLocalRequest('::1', port, new TextEncoder().encode('hi'));

  expect(ipv4Reply).toBe('got hello');
  expect(ipv6Reply).toBe('got hi');

  expect(agent.received.map((frame) => decodeJsonPayload(frame))).toStrictEqual([
    { op: 'dial', network: 'tcp', address: '127.0.0.1:5432' },
    { op: 'dial', network: 'tcp', address: '127.0.0.1:5432' },
  ]);

  expect(writeNotice).not.toHaveBeenCalled();
});

test('#startProxy stops reading an upload at the window while the guest takes none of it', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  // the guest's server takes the dial, then reads nothing, so impd holds
  // its acks once the agent's socket is full
  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
      socket.pause();
    },
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const onWindowFull = mock<(unackedBytes: number) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 80 }],
    { now: () => 0, writeNotice: () => {}, onWindowFull },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const upload = connect({ host: '127.0.0.1', port });

  ctx.stack.defer(() => {
    upload.destroy();
  });

  upload.on('error', () => {});
  upload.end(new Uint8Array(4 * TUNNEL_WINDOW_BYTES));

  await waitFor(() => {
    expect(onWindowFull).toHaveBeenCalled();
  });

  // past the window by one frame at most, as impd allows
  expect(onWindowFull.mock.calls).toSatisfyAll(
    ([unacked]: readonly [number]) =>
      unacked > TUNNEL_WINDOW_BYTES && unacked <= TUNNEL_WINDOW_BYTES + TUNNEL_MAX_FRAME_BYTES,
  );
});

test('#startProxy sends the rest of an upload once the guest takes it again', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const size = 2 * TUNNEL_WINDOW_BYTES;
  const guest = Promise.withResolvers<Socket>();

  // the guest holds the dial unanswered and unread, so the whole upload
  // reaches the client before any ack can; once whole, it answers its size
  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket, _request, frames) => {
      if (frames.length === 1) {
        socket.pause();
        guest.resolve(socket);
      } else if (frames.at(-1)?.type === FRAME_TYPES.stdinEof) {
        const bytes = frames
          .filter((frame) => frame.type === FRAME_TYPES.stdin)
          .reduce((total, frame) => total + frame.payload.byteLength, 0);

        const answer = new TextEncoder().encode(`got ${String(bytes)}`);

        socket.write(encodeFrame(FRAME_TYPES.stdout, answer));
        socket.end(encodeFrame(FRAME_TYPES.stdoutEof));
      }
    },
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const onWindowFull = mock<(unackedBytes: number) => void>();
  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 80 }],
    { now: () => 0, writeNotice, onWindowFull },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const reply = sendLocalRequest('127.0.0.1', port, new Uint8Array(size));

  const dialed = await guest.promise;

  dialed.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));

  await waitFor(() => {
    expect(onWindowFull).toHaveBeenCalled();
  });

  dialed.resume();

  const replied = await reply;

  expect(replied).toBe(`got ${String(size)}`);
  expect(writeNotice).not.toHaveBeenCalled();
});

test('#startProxy fails at once naming a local port in use, before any call to impd', async () => {
  const port = claimFreePorts(1).take();
  const busy = createServer();

  onTestFinished(() => {
    busy.close();
  });

  const listening = Promise.withResolvers<void>();

  busy.listen(port, '127.0.0.1', listening.resolve);

  await listening.promise;

  const started = startProxy(
    { url: 'http://127.0.0.1:1', token: 'root-token', host: null },
    'box',
    [{ local: port, remote: 5432 }],
    { now: () => 0, writeNotice: () => {} },
  );

  await expect(started).rejects.toThrowWithMessage(
    Error,
    new RegExp(
      `^local port ${String(port)} is in use; map another one: impz proxy box \\d+:5432 \\(0:5432 takes any free port\\)$`,
      'u',
    ),
  );
});

test('#startProxy fails naming the local port when only its IPv6 loopback is in use', async () => {
  const port = claimFreePorts(1).take();
  const busy = createServer();

  onTestFinished(() => {
    busy.close();
  });

  const listening = Promise.withResolvers<void>();

  busy.listen(port, '::1', listening.resolve);

  await listening.promise;

  const started = startProxy(
    { url: 'http://127.0.0.1:1', token: 'root-token', host: null },
    'box',
    [{ local: port, remote: 5432 }],
    { now: () => 0, writeNotice: () => {} },
  );

  await expect(started).rejects.toThrowWithMessage(
    Error,
    new RegExp(`^local port ${String(port)} is in use; map another one: impz proxy box `, 'u'),
  );
});

test.skipIf(
  process.getuid?.() === 0 ||
    Number(readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8')) <= 1,
)('#startProxy fails naming a privileged local port, with one above 1023 to map', async () => {
  const started = startProxy(
    { url: 'http://127.0.0.1:1', token: 'root-token', host: null },
    'box',
    [{ local: 1, remote: 80 }],
    { now: () => 0, writeNotice: () => {} },
  );

  await expect(started).rejects.toThrowWithMessage(
    Error,
    'local port 1 needs privileges; map a port above 1023: impz proxy box 8001:80',
  );
});

test('#startProxy rejects an imp that impd does not have, and frees its local port', async () => {
  const ctx = await setupTest();

  const port = claimFreePorts(1).take();

  const started = startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'nope',
    [{ local: port, remote: 80 }],
    { now: () => 0, writeNotice: () => {} },
  );

  await expect(started).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const again = createServer();

  onTestFinished(() => {
    again.close();
  });

  const listening = new Promise<void>((resolve, reject) => {
    again.once('error', reject);
    again.listen(port, '127.0.0.1', resolve);
  });

  await expect(listening).toResolve();
});

test('#startProxy reports impd’s refusal of a dial and resets the local connection', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.end(
        encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
          error: { code: 'DIAL_FAILED', message: 'dial tcp 127.0.0.1:9: connection refused' },
        }),
      );
    },
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 9 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const reply = sendLocalRequest('127.0.0.1', port, new Uint8Array(1));

  await expect(reply).rejects.toMatchObject({ code: 'ECONNRESET' });

  await waitFor(() => {
    expect(writeNotice).toHaveBeenCalledExactlyOnceWith(
      'box:9: DIAL_FAILED: dial tcp 127.0.0.1:9: connection refused',
    );
  });
});

test('#startProxy ends only the tunnel that gets a message that is not JSON, and closes its local connection', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    dial: buildStubDialHandler((asked) => `got ${asked}`),
    stack: ctx.stack,
  });

  // impd itself never sends text that is not JSON, so a proxy injects it
  const faulty = startStubTunnelFaultProxy(ctx.stack, ctx.url);
  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: faulty.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 5432 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const broken = connect({ host: '127.0.0.1', port });
  const brokenEnd = Promise.withResolvers<boolean>();

  broken.on('close', brokenEnd.resolve);

  ctx.stack.defer(() => {
    broken.destroy();
  });

  await waitFor(() => {
    expect(faulty.tunnels[0]?.toClient).toContain('{"type":"opened"}');
  });

  const sibling = connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  const siblingReply = Promise.withResolvers<string>();
  const siblingChunks: Buffer[] = [];

  sibling.on('data', (chunk: Buffer) => {
    siblingChunks.push(chunk);
  });

  sibling.on('error', siblingReply.reject);

  sibling.on('close', () => {
    siblingReply.resolve(Buffer.concat(siblingChunks).toString());
  });

  ctx.stack.defer(() => {
    sibling.destroy();
  });

  await waitFor(() => {
    expect(faulty.tunnels[1]?.toClient).toContain('{"type":"opened"}');
  });

  faulty.sendText(0, 'not json');

  const hadError = await brokenEnd.promise;

  sibling.end('hello');

  const replied = await siblingReply.promise;

  expect(hadError).toBe(false);
  expect(faulty.tunnels[0]?.isClosed).toBe(true);
  expect(replied).toBe('got hello');
  expect(writeNotice).toHaveBeenCalledExactlyOnceWith('box:5432: impd broke the tunnel protocol');
});

test('#startProxy says impd restarted when impd closes an open tunnel to restart', async () => {
  const ctx = await setupTest();

  ctx.fake.agent.version = '0.18.0';

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const dialed = Promise.withResolvers<void>();

  const agent = await startStubAgent(
    buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket,
    (socket) => {
      socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
      dialed.resolve();
    },
  );

  ctx.stack.defer(() => {
    agent.close();
  });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 80 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const reply = sendLocalRequest('127.0.0.1', port, new Uint8Array(1));

  await dialed.promise;

  ctx.impd.api.closeExecSessions();

  await expect(reply).rejects.toMatchObject({ code: 'ECONNRESET' });

  await waitFor(() => {
    expect(writeNotice).toHaveBeenCalledExactlyOnceWith('box:80: impd restarted');
  });
});

test('#startProxy prints one notice for a burst of connections that cannot reach impd', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box' });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 80 }],
    { writeNotice, now: () => Date.UTC(2026, 0, 1) },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  await ctx.server.stop(true);

  const replies = await Promise.allSettled([
    sendLocalRequest('127.0.0.1', port, new Uint8Array(1)),
    sendLocalRequest('127.0.0.1', port, new Uint8Array(1)),
    sendLocalRequest('127.0.0.1', port, new Uint8Array(1)),
  ]);

  expect(replies.map((reply) => reply.status)).toStrictEqual(['rejected', 'rejected', 'rejected']);
  expect(writeNotice).toHaveBeenCalledExactlyOnceWith(`could not reach impd at ${ctx.url}`);
});

test('#startProxy prints the notice again once the quiet time passed without a failure', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box' });

  const writeNotice = mock<(text: string) => void>();
  const clock = { nowMs: Date.UTC(2026, 0, 1) };

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 80 }],
    { writeNotice, now: () => clock.nowMs },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  await ctx.server.stop(true);
  await Promise.allSettled([sendLocalRequest('127.0.0.1', port, new Uint8Array(1))]);

  clock.nowMs += 5001;

  await Promise.allSettled([sendLocalRequest('127.0.0.1', port, new Uint8Array(1))]);

  expect(writeNotice.mock.calls).toStrictEqual([
    [`could not reach impd at ${ctx.url}`],
    [`could not reach impd at ${ctx.url}`],
  ]);
});

test('#proxyCommand prints the notice again once the clock of the command io has moved past the quiet time', async () => {
  const ctx = await setupTest();

  const image = buildMockNewImage({ name: 'ubuntu', sizeBytes: 6 });

  await Bun.write(buildImagePaths(ctx.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(ctx.db, image);
  await createReadyImp(ctx.client, { name: 'box' });

  const port = claimFreePorts(1).take();
  const clock = createFakeClock({ startMs: Date.UTC(2026, 0, 1) });
  const output = { stdout: '', stderr: '' };
  const unreachable = `impz: could not reach impd at ${ctx.url}`;

  const countUnreachable = () =>
    output.stderr.split('\n').filter((line) => line === unreachable).length;

  const sendRequest = () => sendLocalRequest('127.0.0.1', port, new Uint8Array(1));
  const log = spyOn(console, 'log').mockImplementation(() => {});

  onTestFinished(() => {
    log.mockRestore();
  });

  const proxying = runCLIInProcess({
    args: ['proxy', 'box', `${String(port)}:80`],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    clock,
    liveOutput: output,
  });

  await waitFor(() => {
    expect(log).toHaveBeenCalledWith(`forwarding localhost:${String(port)} -> box:80`);
  });

  await ctx.server.stop(true);
  await Promise.allSettled([sendRequest()]);

  const firstCount = countUnreachable();

  await Promise.allSettled([sendRequest()]);

  const quietCount = countUnreachable();

  clock.advance(5001);

  await Promise.allSettled([sendRequest()]);

  process.emit('SIGINT');

  await proxying;

  expect({ firstCount, quietCount, laterCount: countUnreachable() }).toStrictEqual({
    firstCount: 1,
    quietCount: 1,
    laterCount: 2,
  });
});

test('#proxyCommand exits 0 on SIGINT', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const port = claimFreePorts(1).take();

  const child = startCli({
    args: ['proxy', 'box', `${String(port)}:80`],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  onTestFinished(() => {
    child.kill('SIGKILL');
  });

  // before the forwarding line the command drops connections and has no SIGINT
  // handler; a command that fails to start closes stdout without the line, and
  // gets no request or SIGINT, so its own exit code shows
  const forwarding = `forwarding localhost:${String(port)} -> box:80`;

  const sendThenInterrupt = async (): Promise<string> => {
    const answer = await sendLocalRequest('127.0.0.1', port, Buffer.from('ping'));

    child.kill('SIGINT');

    return answer;
  };

  const started = await readStreamUntil(child.stdout, forwarding);

  const reply = started.includes(forwarding) ? await sendThenInterrupt() : null;

  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

  expect({ stdout: started, reply, code, stderr }).toStrictEqual({
    stdout: expect.stringContaining(forwarding),
    reply: 'ping',
    code: 0,
    stderr: '',
  });
});

test('#startProxy reports an agent too old to dial, resets the local connection and asks it nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.agent.version = '0.1.0';

  const imp = await createReadyImp(ctx.client, { name: 'box' });

  const agent = await startTestGuest(buildTestVmPaths(ctx.dataDir, imp.id).vsockSocket, {
    dial: buildStubDialHandler((asked) => `got ${asked}`),
    stack: ctx.stack,
  });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 8080 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const reply = sendLocalRequest('127.0.0.1', port, new Uint8Array(1));

  await expect(reply).rejects.toMatchObject({ code: 'ECONNRESET' });

  await waitFor(() => {
    expect(writeNotice).toHaveBeenCalledExactlyOnceWith(
      expect.toStartWith('box:8080: AGENT_OUTDATED: '),
    );
  });

  expect(agent.received).toStrictEqual([]);
});

test('#startProxy refuses only the connection past 256 open tunnels, and opens one again once they close', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [{ local: 0, remote: 9100 }],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port] = proxy.ports;

  invariant(port !== undefined);

  const held = await Promise.all(
    Array.from({ length: 256 }, async () => {
      const socket = connect({ host: '127.0.0.1', port });

      ctx.stack.defer(() => {
        socket.destroy();
      });

      socket.write('x');

      const received: unknown[] = await once(socket, 'data');

      return { socket, echo: String(received[0]) };
    }),
  );

  const refused = sendLocalRequest('127.0.0.1', port, new Uint8Array(1));

  await expect(refused).rejects.toMatchObject({ code: 'ECONNRESET' });

  const noticesAtLimit = writeNotice.mock.calls.flat();
  const dropped = held.filter((entry) => entry.socket.destroyed);

  for (const entry of held) {
    entry.socket.destroy();
  }

  const reply = await waitFor(() =>
    sendLocalRequest('127.0.0.1', port, new TextEncoder().encode('again')),
  );

  expect(held.map((entry) => entry.echo)).toStrictEqual(Array.from({ length: 256 }, () => 'x'));
  expect(noticesAtLimit).toStrictEqual([expect.toStartWith('box:9100: TUNNEL_LIMIT: ')]);
  expect(dropped).toBeEmpty();
  expect(reply).toBe('again');
});

test('#proxyCommand forwards both mappings to the advertised guest ports', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  ctx.greetings.set(9002, 'north ');
  ctx.greetings.set(9003, 'south ');

  const ports = claimFreePorts(2);
  const first = ports.take();
  const second = ports.take();
  const log = spyOn(console, 'log').mockImplementation(() => {});

  onTestFinished(() => {
    log.mockRestore();
  });

  const proxying = runCLIInProcess({
    args: ['proxy', 'box', `${String(first)}:9002`, `${String(second)}:9003`],
    env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
  });

  try {
    await waitFor(() => {
      expect(log).toHaveBeenCalledWith(`forwarding localhost:${String(first)} -> box:9002`);
      expect(log).toHaveBeenCalledWith(`forwarding localhost:${String(second)} -> box:9003`);
    });

    const replies = await Promise.all([
      sendLocalRequest('127.0.0.1', first, new TextEncoder().encode('one')),
      sendLocalRequest('127.0.0.1', second, new TextEncoder().encode('two')),
    ]);

    expect(replies).toStrictEqual(['north one', 'south two']);
  } finally {
    process.emit('SIGINT');

    await proxying;
  }
});

test('#startProxy says that a sleep lost the connection, and wakes the imp for the next one', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'box' });

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  ctx.greetings.set(9002, 'north ');
  ctx.greetings.set(9003, 'south ');

  const writeNotice = mock<(text: string) => void>();

  const proxy = await startProxy(
    { url: ctx.url, token: ctx.rootToken, host: null },
    'box',
    [
      { local: 0, remote: 9002 },
      { local: 0, remote: 9003 },
    ],
    { now: () => 0, writeNotice },
  );

  ctx.stack.defer(() => {
    proxy.stop();
  });

  const [port, other] = proxy.ports;

  invariant(port !== undefined && other !== undefined);

  const first = await sendLocalRequest('127.0.0.1', other, new TextEncoder().encode('one'));

  const socket = connect({ host: '127.0.0.1', port });

  ctx.stack.defer(() => {
    socket.destroy();
  });

  socket.on('error', () => {});
  socket.write('x');

  await once(socket, 'data');

  await ctx.client.imps.sleep({ name: 'box', waitSeconds: 25 });

  await waitFor(() => {
    expect(socket.closed).toBe(true);
  });

  expect(writeNotice).toHaveBeenCalledExactlyOnceWith(
    'box:9002: the connection in the imp was lost',
  );

  const reply = await sendLocalRequest('127.0.0.1', port, new TextEncoder().encode('again'));
  const imp = await ctx.client.imps.get({ name: 'box' });

  expect({ first, reply }).toStrictEqual({ first: 'south one', reply: 'north again' });
  expect(imp.state).toBe('running');
});

test.each([
  ['80:9', 'port 80 needs root in the imp; pick a port above 1023'],
  ['/run/imp/x.sock:9', "leads to the agent's own sockets"],
])(
  '#runProxy exits 1 with the guest’s reason when it refuses --reverse %s',
  async (reverse, reason) => {
    const ctx = await setupTest();

    await ctx.createTestImage('ubuntu');

    await createReadyImp(ctx.client, { name: 'box' });

    const result = await runCLIInProcess({
      args: ['proxy', 'box', '--reverse', reverse],
      env: { IMP_URL: ctx.url, IMP_TOKEN: ctx.rootToken },
    });

    expect(result).toStrictEqual({
      stdout: '',
      stderr: expect.toInclude(reason),
      code: 1,
    });
  },
);

test('#runProxy prints the usage error for a proxy with no port and no reverse forward', async () => {
  const result = await runCLIInProcess({
    args: ['proxy', 'box'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"usage","message":"name a port to forward, or a --reverse forward"}}\n',
    code: 2,
  });
});

test.each([
  [TUNNEL_CLOSE_LOST, 'the connection in the imp was lost'],
  [TUNNEL_CLOSE_RESTARTING, 'impd restarted'],
  [TUNNEL_CLOSE_PROTOCOL, 'impd broke the tunnel protocol'],
  [4999, 'impd closed the tunnel (code 4999)'],
])('#formatTunnelClose names close code %d as %s', (code, text) => {
  expect(formatTunnelClose(code)).toBe(text);
});
