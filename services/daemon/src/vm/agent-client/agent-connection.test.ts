import { expect, onTestFinished, test } from 'bun:test';
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FRAME_TYPES, OKSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import type { AgentDial } from '../imps-contract/agent-dial';
import { AgentDialError } from '../imps-contract/agent-dial-error';
import { AgentConnectTimeoutError } from './agent-connect-timeout-error';
import { openAgentConnection } from './agent-connection';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-vsock-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { vsockPath: join(directory, 'vsock.sock') };
}

test('it hands over the frames the agent sends after its OK', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  });

  const connection = await openAgentConnection(dialStubAgent(ctx.vsockPath));

  onTestFinished(() => {
    connection.close();
  });

  connection.sendJson(FRAME_TYPES.request, { op: 'ping' });

  const frame = await connection.next();

  expect(frame).toStrictEqual({
    type: FRAME_TYPES.response,
    payload: new TextEncoder().encode('{"ok":true}'),
  });
});

test('it rejects a handshake that Firecracker refuses', async () => {
  const ctx = setupTest();

  const server = createServer((socket) => {
    socket.end('FAILURE\n');
  });

  await new Promise<void>((resolve) => {
    server.listen(ctx.vsockPath, resolve);
  });

  onTestFinished(() => {
    server.close();
  });

  await expect(openAgentConnection(dialStubAgent(ctx.vsockPath))).rejects.toThrow(
    /^vsock handshake refused: "FAILURE" \(at the awaiting-ok stage after \d+ ms\)$/u,
  );
});

test('it rejects when the socket closes during the handshake', async () => {
  const ctx = setupTest();

  const server = createServer((socket) => {
    socket.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(ctx.vsockPath, resolve);
  });

  onTestFinished(() => {
    server.close();
  });

  await expect(openAgentConnection(dialStubAgent(ctx.vsockPath))).rejects.toThrow(
    /^vsock closed during the handshake \(at the (?:connecting|awaiting-ok) stage after \d+ ms\)$/u,
  );
});

test('it rejects when the handshake gets no answer within the timeout', async () => {
  const ctx = setupTest();
  const server = createServer(() => {});

  await new Promise<void>((resolve) => {
    server.listen(ctx.vsockPath, resolve);
  });

  onTestFinished(() => {
    server.close();
  });

  await expect(openAgentConnection(dialStubAgent(ctx.vsockPath), 1)).rejects.toThrow(
    /^agent connection timed out after 1 ms \(the dial was at the \w+-?\w* stage after \d+ ms\)$/u,
  );
});

test('it closes the socket of a handshake that gets no answer within the timeout', async () => {
  const ctx = setupTest();
  const closed = Promise.withResolvers<void>();

  const server = createServer((socket) => {
    socket.on('close', closed.resolve);

    // a socket nobody reads never sees its peer's end
    socket.resume();
  });

  await new Promise<void>((resolve) => {
    server.listen(ctx.vsockPath, resolve);
  });

  onTestFinished(() => {
    server.close();
  });

  const [opened] = await Promise.allSettled([
    openAgentConnection(dialStubAgent(ctx.vsockPath), 50),
    closed.promise,
  ]);

  expect(opened).toMatchObject({
    status: 'rejected',
    reason: expect.objectContaining({ name: 'AgentConnectTimeoutError', timeoutMs: 50 }),
  });
});

test('it rejects with the connect error when nothing listens on the vsock socket', async () => {
  const ctx = setupTest();

  // A hard link to a unix socket file outlives the server's listener on it.
  const server = createServer(() => {});
  const listenPath = `${ctx.vsockPath}.listen`;

  await new Promise<void>((resolve) => {
    server.listen(listenPath, resolve);
  });

  // Node hands the close callback an error when the server is already closed.
  onTestFinished(() => {
    server.close(() => {});
  });

  linkSync(listenPath, ctx.vsockPath);

  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

  await expect(openAgentConnection(dialStubAgent(ctx.vsockPath))).rejects.toMatchObject({
    name: 'AgentDialError',
    stage: 'connecting',
    elapsedMs: expect.toBeWithin(0, 5000),
    cause: { code: 'ECONNREFUSED' },
  });
});

test('it rejects a vsock path that is not a socket', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.vsockPath, '');

  await expect(openAgentConnection(dialStubAgent(ctx.vsockPath))).rejects.toThrowWithMessage(
    Error,
    `${ctx.vsockPath} is not a socket`,
  );
});

test('it carries the stage of a dial that reports one in its timeout error', async () => {
  const dial: AgentDial = {
    connect: (_port, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new AgentDialError('vsock handshake abandoned', 'awaiting-ok', 7));
        });
      }),
  };

  const [opened] = await Promise.allSettled([openAgentConnection(dial, 5)]);

  expect(opened).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      name: 'AgentConnectTimeoutError',
      timeoutMs: 5,
      stage: 'awaiting-ok',
      elapsedMs: 7,
    }),
  });

  expect(
    opened.status === 'rejected' && opened.reason instanceof AgentConnectTimeoutError,
  ).toBeTrue();
});

test('it leaves the stage of its timeout error empty for a dial that reports none', async () => {
  const dial: AgentDial = { connect: () => new Promise(() => {}) };

  await expect(openAgentConnection(dial, 5)).rejects.toMatchObject({
    message: 'agent connection timed out after 5 ms',
    stage: null,
    elapsedMs: null,
  });
});

test('it carries the stage of a dial that rejects several awaits after the abort', async () => {
  const dial: AgentDial = {
    connect: async (_port, signal) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve();
        });
      });

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      throw new AgentDialError('vsock handshake abandoned', 'awaiting-ok', 7);
    },
  };

  await expect(openAgentConnection(dial, 5)).rejects.toMatchObject({
    name: 'AgentConnectTimeoutError',
    stage: 'awaiting-ok',
    elapsedMs: 7,
  });
});
