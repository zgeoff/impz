import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { openUpstreamSocket } from '../../../platform/http/open-upstream-socket';
import { buildMockCredential } from '../../../test-utils/network/build-mock-credential';
import { startStubStalledSocketApp } from '../../../test-utils/network/start-stub-stalled-socket-app';
import type { AdmitDeps } from './admit-request';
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

  const audits: Parameters<AdmitDeps['recordAudit']>[0][] = [];

  const terminators = createTerminators({
    socketDir: join(ctx.directory, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: (_key, connections) => (request, server) =>
      relayWebSocket(
        {
          impId: 'imp-1',
          impName: 'dev',
          host: 'search.example.com',
          now: Date.now,
          findCredential: () => Promise.resolve(buildMockCredential({ upstream: app.origin })),
          resolveUpstream: (host) => ({ origin: `https://${host}`, ca: null }),
          recordAudit: (entry) => {
            audits.push(entry);
          },
          connections,
          openUpstreamSocket,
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
    impName: 'dev',
    impProject: null,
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
  expect(audits).toHaveLength(2);
});
