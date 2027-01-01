import { expect, mock, onTestFinished, test } from 'bun:test';
import { faker } from '@faker-js/faker';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import { TUNNEL_MAX_FRAME_BYTES, TUNNEL_WINDOW_BYTES } from '@impz/api';
import { readVmIdentity, writeVmIdentity } from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubDialHandler } from '@impz/testing/stand-in/vm/build-stub-dial-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { createImpClient } from '../create-imp-client';
import { openForwardTunnel } from './open-forward-tunnel';
import type { ForwardTunnelEnd } from './open-forward-tunnel';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const rootToken = faker.string.alphanumeric(32);

  const harness = await startTestImpd(stack, { rootToken });

  const url = harness.url;

  return {
    createTestImage: harness.createTestImage,
    dataDir: harness.dataDir,
    client: createImpClient({ url, token: rootToken }),
    baseUrl: url,
    token: rootToken,
  };
}

test('it relays bytes and the eof both ways to the port in the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await startTestGuest(paths.vsockSocket, {
    dial: buildStubDialHandler((asked) => `got ${asked}`),
  });

  const replies: string[] = [];
  const ended = Promise.withResolvers<ForwardTunnelEnd>();
  const onEof = mock<() => void>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.baseUrl,
    token: ctx.token,
    name: 'box',
    port: 5432,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {
      tunnel.send(new TextEncoder().encode('hello'));
      tunnel.sendEof();
    },
    onData: (data) => {
      replies.push(new TextDecoder().decode(data));
    },
    onEof,
    onEnd: ended.resolve,
  });

  onTestFinished(() => {
    tunnel.close();
  });

  const end = await ended.promise;

  expect(end).toStrictEqual({ kind: 'done' });
  expect(replies.join('')).toBe('got hello');
  expect(onEof).toHaveBeenCalledOnce();
});

test('it holds bytes past the window until impd acks them', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  const agent = await startStubAgent(paths.vsockSocket, (socket) => {
    socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
    socket.pause();
  });

  onTestFinished(() => {
    agent.close();
  });

  const accepted = Promise.withResolvers<boolean>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.baseUrl,
    token: ctx.token,
    name: 'box',
    port: 80,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {
      accepted.resolve(tunnel.send(new Uint8Array(4 * TUNNEL_WINDOW_BYTES)));
    },
    onData: () => {},
    onEof: () => {},
    onEnd: () => {},
  });

  onTestFinished(() => {
    tunnel.close();
  });

  const isAccepted = await accepted.promise;

  expect(isAccepted).toBeFalse();

  await waitFor(() => {
    expect(tunnel.countUnackedBytes()).toBeGreaterThan(TUNNEL_WINDOW_BYTES);
  });

  expect(tunnel.countUnackedBytes()).toBeLessThanOrEqual(
    TUNNEL_WINDOW_BYTES + TUNNEL_MAX_FRAME_BYTES,
  );
});

test('it ends as failed with impd’s code when the dial in the imp fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  const agent = await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, {
        error: { code: 'DIAL_FAILED', message: 'dial tcp 127.0.0.1:9: connection refused' },
      }),
    );
  });

  onTestFinished(() => {
    agent.close();
  });

  const ended = Promise.withResolvers<ForwardTunnelEnd>();
  const onOpened = mock<() => void>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.baseUrl,
    token: ctx.token,
    name: 'box',
    port: 9,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened,
    onData: () => {},
    onEof: () => {},
    onEnd: ended.resolve,
  });

  onTestFinished(() => {
    tunnel.close();
  });

  const end = await ended.promise;

  expect(end).toStrictEqual({
    kind: 'failed',
    code: 'DIAL_FAILED',
    message: 'dial tcp 127.0.0.1:9: connection refused',
  });

  expect(onOpened).not.toHaveBeenCalled();
});

test('it ends as unreachable when nothing answers at impd’s address', async () => {
  const ended = Promise.withResolvers<ForwardTunnelEnd>();

  const tunnel = openForwardTunnel({
    baseUrl: `http://127.0.0.1:${String(claimFreePorts(1).take())}`,
    token: 'root-token',
    name: 'box',
    port: 80,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {},
    onData: () => {},
    onEof: () => {},
    onEnd: ended.resolve,
  });

  onTestFinished(() => {
    tunnel.close();
  });

  const end = await ended.promise;

  expect(end).toStrictEqual({ kind: 'unreachable' });
});

test('it calls nothing back once the caller closed it', async () => {
  const ctx = await setupTest();

  const onEnd = mock<(end: ForwardTunnelEnd) => void>();
  const closed = Promise.withResolvers<void>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.baseUrl,
    token: ctx.token,
    name: 'box',
    port: 80,
    connect: (url, headers) => {
      const ws = new WebSocket(url, { headers: { ...headers } });

      ws.addEventListener('close', () => {
        closed.resolve();
      });

      return ws;
    },
    onOpened: () => {},
    onData: () => {},
    onEof: () => {},
    onEnd,
  });

  tunnel.close();

  await closed.promise;

  expect(onEnd).not.toHaveBeenCalled();
});

test('it ends as failed when the caller fails to take the data', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'box', image: 'ubuntu' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const identity = readVmIdentity(paths);

  invariant(identity);
  writeVmIdentity(paths, { ...identity, agentVersion: '0.18.0' });

  await startTestGuest(paths.vsockSocket, {
    dial: buildStubDialHandler((asked) => `got ${asked}`),
  });

  const ended = Promise.withResolvers<ForwardTunnelEnd>();

  const tunnel = openForwardTunnel({
    baseUrl: ctx.baseUrl,
    token: ctx.token,
    name: 'box',
    port: 5432,
    connect: (url, headers) => new WebSocket(url, { headers: { ...headers } }),
    onOpened: () => {
      tunnel.send(new TextEncoder().encode('hello'));
      tunnel.sendEof();
    },
    onData: () => Promise.reject(new Error('the disk is full')),
    onEof: () => {},
    onEnd: ended.resolve,
  });

  onTestFinished(() => {
    tunnel.close();
  });

  const end = await ended.promise;

  expect(end).toStrictEqual({ kind: 'failed', code: null, message: 'the disk is full' });
});
