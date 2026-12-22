import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConnectionSchema,
  ErrorResponseSchema,
  FRAME_TYPES,
  ListeningSchema,
  OKSchema,
  decodeJsonPayload,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import invariant from 'tiny-invariant';
import { dialStubAgent } from '../../test-utils/vm/dial-stub-agent';
import { openAccept, openListener } from './open-listener';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-agentfwd-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { vsockPath: join(directory, 'vsock.sock') };
}

test('#openListener asks the agent for an ssh-agent socket', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        path: '/run/imp/ssh-agent/ab/agent.sock',
        listener: 'ab',
      }),
    );
  });

  await openListener(dialStubAgent(ctx.vsockPath), { network: 'ssh-agent' });

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({ op: 'agent.listen' });
});

test('#openListener answers with its socket, then names each client', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.write(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        path: '/run/imp/ssh-agent/ab/agent.sock',
        listener: 'ab',
      }),
    );

    socket.write(encodeMessageFrame(FRAME_TYPES.connection, ConnectionSchema, { id: 1 }));
    socket.end(encodeMessageFrame(FRAME_TYPES.connection, ConnectionSchema, { id: 2 }));
  });

  const listener = await openListener(dialStubAgent(ctx.vsockPath), { network: 'ssh-agent' });
  const ids = await Array.fromAsync(listener.connections());

  expect(listener).toMatchObject({
    path: '/run/imp/ssh-agent/ab/agent.sock',
    port: null,
    id: 'ab',
  });

  expect(ids).toStrictEqual([1, 2]);
});

test('#openListener rejects with AGENT_OUTDATED for an agent from before agent forwarding', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op agent.listen' },
      }),
    );
  });

  await expect(
    openListener(dialStubAgent(ctx.vsockPath), { network: 'ssh-agent' }),
  ).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    detail: "the imp's agent has no ssh-agent forwarding yet; stop and start the imp to update it",
  });
});

test('#openListener listens on a port the agent picks', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        port: 41_000,
        listener: 'cd',
      }),
    );
  });

  const listener = await openListener(dialStubAgent(ctx.vsockPath), { network: 'tcp', port: 0 });

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'listen',
    network: 'tcp',
    address: '127.0.0.1:0',
  });

  expect(listener).toMatchObject({ port: 41_000, path: null, id: 'cd' });
});

test('#openListener listens on a socket the agent makes for a null path', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        path: '/run/imp/forward/cd/sock',
        listener: 'cd',
      }),
    );
  });

  const listener = await openListener(dialStubAgent(ctx.vsockPath), {
    network: 'unix',
    path: null,
  });

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'listen',
    network: 'unix',
    address: '',
  });

  expect(listener).toMatchObject({ port: null, path: '/run/imp/forward/cd/sock', id: 'cd' });
});

test('#openListener listens on the socket path it is given', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ListeningSchema, {
        ok: true,
        path: '/tmp/atc.sock',
        listener: 'cd',
      }),
    );
  });

  await openListener(dialStubAgent(ctx.vsockPath), { network: 'unix', path: '/tmp/atc.sock' });

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'listen',
    network: 'unix',
    address: '/tmp/atc.sock',
  });
});

test('#openListener rejects with AGENT_OUTDATED for an agent from before reverse forwards', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'UNKNOWN_OP', message: 'unknown op listen' },
      }),
    );
  });

  await expect(
    openListener(dialStubAgent(ctx.vsockPath), { network: 'tcp', port: 0 }),
  ).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    detail: "the imp's agent has no reverse forwards yet; stop and start the imp to update it",
  });
});

test('#openListener rejects when the agent closes the connection before it answers', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end();
  });

  await expect(
    openListener(dialStubAgent(ctx.vsockPath), { network: 'ssh-agent' }),
  ).rejects.toThrowWithMessage(Error, 'agent closed the listen connection before it answered');
});

test('#openAccept names its listener and client', async () => {
  const ctx = setupTest();

  const agent = await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  });

  const stream = await openAccept(dialStubAgent(ctx.vsockPath), 'ab', 7);

  stream.close();

  const [request] = agent.received;

  invariant(request);

  expect(decodeJsonPayload(request)).toStrictEqual({
    op: 'agent.accept',
    listener: 'ab',
    connection: 7,
  });
});

test('#openAccept rejects with NO_CONNECTION for a client that is gone', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'NO_CONNECTION', message: 'no waiting connection 7' },
      }),
    );
  });

  await expect(openAccept(dialStubAgent(ctx.vsockPath), 'ab', 7)).rejects.toMatchObject({
    code: 'NO_CONNECTION',
    detail: 'no waiting connection 7',
  });
});

test('#openListener names the guest and the listener answer when the agent never answers', async () => {
  const ctx = setupTest();

  await startStubAgent(ctx.vsockPath, () => {});

  await expect(
    openListener(dialStubAgent(ctx.vsockPath), { network: 'ssh-agent' }, 1),
  ).rejects.toThrowWithMessage(Error, 'the agent sent no listener answer within 1 ms');
});
