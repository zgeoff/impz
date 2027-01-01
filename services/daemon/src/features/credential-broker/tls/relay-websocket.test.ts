import { expect, mock, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { openUpstreamSocket } from '../../../platform/http/open-upstream-socket';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { buildMockCredential } from '../../../test-utils/services/build-mock-credential';
import { startStubStalledSocketApp } from '../../../test-utils/services/start-stub-stalled-socket-app';
import type { OpenUpstreamSocket } from '../types';
import { loadOrCreateBrokerCa } from './broker-ca';
import { relayWebSocket } from './relay-websocket';
import { createTerminators } from './terminators';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-relay-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const ca = await loadOrCreateBrokerCa(join(directory, 'ca'), Date.now);

  return { stack, directory, ca };
}

test('it closes a guest that gets further ahead of the service than the limit', async () => {
  const ctx = await setupTest();
  const app = await startStubStalledSocketApp(ctx.stack);

  const terminators = createTerminators({
    socketDir: join(ctx.directory, 'run'),
    log: buildImpdLog('broker'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: (_key, connections) => (request, server) =>
      relayWebSocket(
        {
          impId: 'imp-1',
          impName: 'dev',
          host: 'search.example.com',
          now: Date.now,
          findCredential: () => Promise.resolve(buildMockCredential({ origin: app.origin })),
          resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
          recordAudit: () => {},
          connections,
          openUpstreamSocket: (target, protocols, headers, options) =>
            openUpstreamSocket(target, protocols, headers, {
              ...options,
              startTimer: startRealTimer,
            }),
          maxQueueBytes: 65_536,
        },
        request,
        server,
      ),
  });

  ctx.stack.defer(() => terminators.stop());

  const path = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    host: 'search.example.com',
  });

  const socket = new WebSocket(`wss+unix://${path}:/`, {
    headers: { host: 'search.example.com' },
    tls: { rejectUnauthorized: false },
  });

  const closes: { code: number; reason: string }[] = [];

  socket.addEventListener('close', (event) => {
    closes.push({ code: event.code, reason: event.reason });
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  const message = new Uint8Array(65_536);

  // 8 MiB, which is more than the limit and what the kernel holds for a connection
  for (let sent = 0; sent < 128; sent += 1) {
    socket.send(message);
  }

  await waitFor(() => {
    expect(closes).toHaveLength(1);
  });

  expect(closes).toStrictEqual([{ code: 1013, reason: 'the service fell behind' }]);
});

test('it opens no connection to the service when the grant goes while its credential is read', async () => {
  const ctx = await setupTest();

  const openUpstream = mock<OpenUpstreamSocket>(() => Promise.reject(new Error('not expected')));
  const statuses: number[] = [];

  const terminators = createTerminators({
    socketDir: join(ctx.directory, 'run'),
    log: buildImpdLog('broker'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => (request, server) =>
      relayWebSocket(
        {
          impId: 'imp-1',
          impName: 'dev',
          host: 'search.example.com',
          now: Date.now,
          findCredential: () => Promise.resolve(buildMockCredential()),
          resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
          recordAudit: (entry) => {
            statuses.push(entry.status);
          },
          connections: {
            track: (close) => {
              // the revoke lands before the read of the credential answers
              queueMicrotask(close);

              return () => {};
            },
          },
          openUpstreamSocket: openUpstream,
        },
        request,
        server,
      ),
  });

  ctx.stack.defer(() => terminators.stop());

  const path = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    host: 'search.example.com',
  });

  const socket = new WebSocket(`wss+unix://${path}:/`, {
    headers: { host: 'search.example.com' },
    tls: { rejectUnauthorized: false },
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  expect(statuses).toStrictEqual([403]);
  expect(openUpstream).not.toHaveBeenCalled();
});

test('it opens no connection to the service for a guest that left while its credential was read', async () => {
  const ctx = await setupTest();

  const openUpstream = mock<OpenUpstreamSocket>(() => Promise.reject(new Error('not expected')));
  const recordAudit = mock(() => {});
  const reading = Promise.withResolvers<AbortSignal>();
  const credential = Promise.withResolvers<ReturnType<typeof buildMockCredential>>();
  const answered = Promise.withResolvers<number | undefined>();

  const terminators = createTerminators({
    socketDir: join(ctx.directory, 'run'),
    log: buildImpdLog('broker'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: (_key, connections) => async (request, server) => {
      const response = await relayWebSocket(
        {
          impId: 'imp-1',
          impName: 'dev',
          host: 'search.example.com',
          now: Date.now,
          findCredential: () => {
            reading.resolve(request.signal);

            return credential.promise;
          },
          resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
          recordAudit,
          connections,
          openUpstreamSocket: openUpstream,
        },
        request,
        server,
      );

      answered.resolve(response?.status);

      return response;
    },
  });

  ctx.stack.defer(() => terminators.stop());

  const path = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    host: 'search.example.com',
  });

  const socket = new WebSocket(`wss+unix://${path}:/`, {
    headers: { host: 'search.example.com' },
    tls: { rejectUnauthorized: false },
  });

  const guest = await reading.promise;

  socket.close();

  await waitFor(() => {
    expect(guest.aborted).toBeTrue();
  });

  credential.resolve(buildMockCredential());

  const status = await answered.promise;

  expect(status).toBe(499);
  expect(openUpstream).not.toHaveBeenCalled();
  expect(recordAudit).not.toHaveBeenCalled();
});
