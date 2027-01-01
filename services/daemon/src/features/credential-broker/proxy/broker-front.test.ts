import { expect, mock, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRangeMatcher } from '@impz/shared/addresses/build-range-matcher';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { claimFreePorts } from '@zgeoff/testing/process';
import { buildRefused } from '../../../core/tables/refused';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { isTunnelAllowed } from '../../../services/network-policy/build-allow-rules';
import { REFUSED_RANGES4 } from '../../../services/network-policy/refused-ranges4';
import { resolveTunnelTarget } from '../../../services/network-policy/resolve-tunnel-target';
import { createStubGuestNetwork } from '../../../test-utils/network/create-stub-guest-network';
import { startStubBrokerGuestSocket } from '../../../test-utils/network/start-stub-broker-guest-socket';
import { startStubBrokerReplyTarget } from '../../../test-utils/network/start-stub-broker-reply-target';
import { startStubEchoServer } from '../../../test-utils/network/start-stub-echo-server';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { startBrokerFront } from './broker-front';
import type { BrokerFrontDeps } from './broker-front';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack };
}

test('it turns away an imp past its connection cap with 503', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    maxConnectionsPerLease: 1,
  });

  ctx.stack.defer(() => front.stop());

  await startStubBrokerGuestSocket(ctx.stack, { port: front.port, address: '127.0.0.2' });

  const second = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await expect(second.reply).resolves.toBe(
    'HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\ncontent-length: 42\r\nconnection: close\r\n\r\ntoo many broker connections from this imp\n',
  );
});

test('it cuts off a client whose time to finish its head runs out mid-head', async () => {
  const ctx = setupTest();

  const deadline = new AbortController();

  const reading = Promise.withResolvers<void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),

    startDeadline: () => {
      reading.resolve();

      return deadline.signal;
    },
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await reading.promise;

  guest.write('CONNECT github.com:443 HTTP/1.1\r\n');
  deadline.abort();

  await expect(guest.reply).resolves.toBe('');
});

test('it cuts off a client whose time is up before its head is read', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    startDeadline: () => AbortSignal.abort(),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT github.com:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test('it gives a client 10 seconds to send its head', async () => {
  const ctx = setupTest();

  const startDeadline = mock<(durationMs: number) => AbortSignal>(
    () => new AbortController().signal,
  );

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    startDeadline,
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('GET / HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(startDeadline).toHaveBeenNthCalledWith(1, 10_000);
});

test('it cuts off a head past the size limit', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write(`CONNECT github.com:443 HTTP/1.1\r\nx-pad: ${'a'.repeat(9000)}`);

  await expect(guest.reply).resolves.toBe('');
});

test('it closes a connection from a slot with no imp', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () => Promise.resolve(undefined),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT github.com:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test('it closes a connection whose imp row changed while its head came', async () => {
  const ctx = setupTest();
  const readPeer = mock<BrokerFrontDeps['readPeer']>();

  readPeer
    .mockResolvedValueOnce({
      id: 'imp-1',
      name: 'dev',
      project: null,
      owner: null,
      labels: {},
      egress: { mode: 'open', allow: [] },
    })
    .mockResolvedValueOnce({
      id: 'imp-2',
      name: 'other',
      project: null,
      owner: null,
      labels: {},
      egress: { mode: 'open', allow: [] },
    });

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer,
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test.each([
  {
    line: 'CONNECT host.test:443',
    method: 'CONNECT',
    host: 'host.test',
    status: 403,
    reason: 'egress-policy',
  },
  { line: 'GET /', method: 'GET', host: null, status: 405, reason: 'not-connect' },
] as const)(
  'it audits a refused $line under the project the imp moved to while its head came',
  async (row) => {
    const ctx = setupTest();
    const readPeer = mock<BrokerFrontDeps['readPeer']>();
    const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

    readPeer
      .mockResolvedValueOnce({
        id: 'imp-1',
        name: 'dev',
        project: 'garden',
        owner: null,
        labels: {},
        egress: { mode: 'none', allow: [] },
      })
      .mockResolvedValueOnce({
        id: 'imp-1',
        name: 'dev',
        project: 'meadow',
        owner: null,
        labels: {},
        egress: { mode: 'none', allow: [] },
      });

    const front = await startBrokerFront(claimFreePorts(1).take(), {
      now: () => Date.UTC(2026, 0, 1),
      log: buildImpdLog('broker'),
      isTunnelAllowed,
      ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
      recordAudit,
      readPeer,
      isGranted: () => Promise.resolve(false),
      openTerminator: () => Promise.reject(new Error('no terminator in this test')),
      resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    });

    ctx.stack.defer(() => front.stop());

    const guest = await startStubBrokerGuestSocket(ctx.stack, {
      port: front.port,
      address: '127.0.0.2',
    });

    guest.write(`${row.line} HTTP/1.1\r\n\r\n`);

    await guest.reply;

    expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
      {
        impId: 'imp-1',
        impName: 'dev',
        secretName: null,
        at: new Date(Date.UTC(2026, 0, 1)),
        method: row.method,
        host: row.host,
        path: null,
        status: row.status,
        requestBytes: 0,
        responseBytes: 0,
        durationMs: expect.any(Number),
        reason: row.reason,
      },
      {
        leaseId: expect.any(String),
        imp: {
          id: 'imp-1',
          name: 'dev',
          project: 'meadow',
          owner: null,
          labels: {},
          egress: { mode: 'none', allow: [] },
        },
      },
    );
  },
);

test('it refuses a tunnel to a target the check refuses with a 403 that says why', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: (host) =>
      resolveTunnelTarget(host, {
        resolve: () => Promise.resolve(['10.0.0.1']),
        readHostAddresses: () => new Set(),
        isRefused: buildRangeMatcher(REFUSED_RANGES4),
        hasIPv6: false,
      }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT inside.test:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe(
    'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: 63\r\nconnection: close\r\n\r\ninside.test resolves to 10.0.0.1, which a tunnel may not reach\n',
  );
});

test("it resolves a public imp's tunnel under the public policy", async () => {
  const ctx = setupTest();
  const resolve = mock<BrokerFrontDeps['resolveTunnelTarget']>();

  resolve.mockResolvedValue(buildRefused('FORBIDDEN', 'host.test resolves to 8.8.4.4'));

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'public', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: resolve,
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(resolve).toHaveBeenCalledExactlyOnceWith('host.test', 'public');
});

test('it answers 502 when resolving the target fails for another reason', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: (host) =>
      resolveTunnelTarget(host, {
        resolve: () => Promise.reject(new Error('getaddrinfo ENOTFOUND host.test')),
        readHostAddresses: () => new Set(),
        isRefused: () => false,
        hasIPv6: false,
      }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe(
    'HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\ncontent-length: 32\r\nconnection: close\r\n\r\ngetaddrinfo ENOTFOUND host.test\n',
  );
});

test('it answers 502 when the tunnel target refuses the connection', async () => {
  const ctx = setupTest();
  const deadPort = claimFreePorts(1).take();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address) => createConnection({ host: address, port: deadPort }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe(
    'HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\ncontent-length: 18\r\nconnection: close\r\n\r\ncould not connect\n',
  );
});

test('it tunnels a granted host on a port other than 443 without a grant lookup', async () => {
  const ctx = setupTest();

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const isGranted = mock(() => Promise.resolve(true));

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted,
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address) => createConnection({ host: address, port: target.port }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write(
    'CONNECT api.github.com:22 HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\nHost: api.github.com\r\n\r\n',
  );

  const reply = await guest.reply;

  expect(reply).toBe(
    'HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ntunnel',
  );

  expect(target.received).toStrictEqual(['GET / HTTP/1.1\r\nHost: api.github.com\r\n\r\n']);
  expect(isGranted).not.toHaveBeenCalled();
});

test('it logs a failure of the connection and closes it', async () => {
  const ctx = setupTest();
  const logs = captureImpdLogs();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(true),
    openTerminator: () => Promise.reject(new Error('the terminator would not start')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  const reply = await guest.reply;

  expect(reply).toBe('');
  expect(logs).toStrictEqual(['WARNING impd.broker the terminator would not start']);
});

test('it records a refused audit row for an imp past its connection cap', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: 'acme',
        owner: { iss: 'host:h1', sub: 'token:t1' },
        labels: { tier: 'web' },
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    maxConnectionsPerLease: 1,
  });

  ctx.stack.defer(() => front.stop());

  await startStubBrokerGuestSocket(ctx.stack, { port: front.port, address: '127.0.0.2' });

  const second = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await second.reply;

  expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
    {
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method: null,
      host: null,
      path: null,
      status: 503,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'connection-limit',
    },
    {
      leaseId: 'lease-0-0',
      imp: expect.objectContaining({
        project: 'acme',
        owner: { iss: 'host:h1', sub: 'token:t1' },
        labels: { tier: 'web' },
      }),
    },
  );
});

test('it records a refused audit row with the method of a head that is not a CONNECT', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write(
    'POST http://api.github.com/repos?token=query-secret HTTP/1.1\r\nAuthorization: Bearer header-secret\r\n\r\nbody-secret',
  );

  await guest.reply;

  expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
    {
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method: 'POST',
      host: null,
      path: null,
      status: 405,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'not-connect',
    },
    {
      leaseId: 'lease-0-0',
      imp: expect.objectContaining({ project: null, owner: null, labels: {} }),
    },
  );
});

test('it cuts the host of a refused audit row at 253 characters', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'none', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write(`CONNECT [${'a'.repeat(300)}]:443 HTTP/1.1\r\n\r\n`);

  await guest.reply;

  expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ host: 'a'.repeat(253), reason: 'egress-policy' }),
    {
      leaseId: 'lease-0-0',
      imp: expect.objectContaining({ project: null, owner: null, labels: {} }),
    },
  );
});

test('it records a refused audit row for a tunnel the egress policy does not allow', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'none', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT exfil.test:22 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
    {
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method: 'CONNECT',
      host: 'exfil.test',
      path: null,
      status: 403,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'egress-policy',
    },
    {
      leaseId: 'lease-0-0',
      imp: expect.objectContaining({ project: null, owner: null, labels: {} }),
    },
  );
});

test('it records a refused audit row for a tunnel to an address the check refuses', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: (host) =>
      resolveTunnelTarget(host, {
        resolve: () => Promise.resolve(['10.0.0.1']),
        readHostAddresses: () => new Set(),
        isRefused: buildRangeMatcher(REFUSED_RANGES4),
        hasIPv6: false,
      }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT inside.test:443 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
    {
      impId: 'imp-1',
      impName: 'dev',
      secretName: null,
      at: expect.toBeValidDate(),
      method: 'CONNECT',
      host: 'inside.test',
      path: null,
      status: 403,
      requestBytes: 0,
      responseBytes: 0,
      durationMs: expect.toBeNumber(),
      reason: 'address-refused',
    },
    {
      leaseId: 'lease-0-0',
      imp: expect.objectContaining({ project: null, owner: null, labels: {} }),
    },
  );
});

test('it records no audit row when resolving the target fails', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: (host) =>
      resolveTunnelTarget(host, {
        resolve: () => Promise.reject(new Error('getaddrinfo ENOTFOUND host.test')),
        readHostAddresses: () => new Set(),
        isRefused: () => false,
        hasIPv6: false,
      }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(recordAudit).not.toHaveBeenCalled();
});

test('it records no audit row for a connection from a slot with no imp', async () => {
  const ctx = setupTest();
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () => Promise.resolve(undefined),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(recordAudit).not.toHaveBeenCalled();
});

test('it closes a connection from a slot whose lease is not open, though the slot has an imp', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  guests.retireLease(0);

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test('it closes a connection from an address that holds no lease', async () => {
  const ctx = setupTest();
  const readPeer = mock<BrokerFrontDeps['readPeer']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer,
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.3',
  });

  guest.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await guest.reply;

  expect(readPeer).not.toHaveBeenCalled();
});

test('it closes a granted connection whose lease retires while its head arrives, and opens no terminator', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const openTerminator = mock<BrokerFrontDeps['openTerminator']>(() =>
    Promise.resolve(join(tmpdir(), 'no-such-terminator.sock')),
  );

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => {
      guests.retireLease(0);

      return Promise.resolve(true);
    },
    openTerminator,
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  const reply = await guest.reply;

  expect(reply).toBe('');
  expect(openTerminator).not.toHaveBeenCalled();
});

test('it closes a granted connection whose lease retires while its terminator opens', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(true),
    openTerminator: () => {
      guests.retireLease(0);

      return Promise.resolve(join(tmpdir(), 'no-such-terminator.sock'));
    },
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toBe('');
});

test('it dials no terminator for a guest that leaves while the terminator opens', async () => {
  const ctx = setupTest();

  const directory = await mkdtemp(join(tmpdir(), 'broker-front-'));

  ctx.stack.defer(() => rm(directory, { recursive: true, force: true }));

  const path = join(directory, 'terminator.sock');
  const accepted = Promise.withResolvers<Socket>();
  const listening = Promise.withResolvers<void>();
  const dials: string[] = [];

  const terminator = createServer((socket) => {
    dials.push('dial');
    socket.on('error', () => {});
    socket.end('terminated');
  });

  ctx.stack.defer(() => {
    terminator.close();
  });

  terminator.listen(path, listening.resolve);

  await listening.promise;

  const openTerminator = mock<BrokerFrontDeps['openTerminator']>(() => Promise.resolve(path));

  openTerminator.mockImplementationOnce(async () => {
    const socket = await accepted.promise;

    const closed = once(socket, 'close');

    socket.destroy();

    await closed;

    return path;
  });

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(true),
    openTerminator,
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());
  front.server.once('connection', accepted.resolve);

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  first.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  await first.reply;

  await waitFor(() => {
    expect(openTerminator).toHaveBeenCalledTimes(1);
  });

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  await expect(next.reply).resolves.toBe('HTTP/1.1 200 Connection Established\r\n\r\nterminated');

  expect(dials).toStrictEqual(['dial']);
});

test('it frees the place under the cap of a guest that leaves while its imp is read', async () => {
  const ctx = setupTest();
  const accepted = Promise.withResolvers<Socket>();

  const peer: Awaited<ReturnType<BrokerFrontDeps['readPeer']>> = {
    id: 'imp-0',
    name: 'dev',
    project: null,
    owner: null,
    labels: {},
    egress: { mode: 'open', allow: [] },
  };

  const readPeer = mock<BrokerFrontDeps['readPeer']>(() => Promise.resolve(peer));

  readPeer.mockImplementationOnce(async () => {
    const socket = await accepted.promise;

    const closed = once(socket, 'close');

    socket.destroy();

    await closed;

    return peer;
  });

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer,
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no such host')),
    maxConnectionsPerLease: 1,
  });

  ctx.stack.defer(() => front.stop());
  front.server.once('connection', accepted.resolve);

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await first.reply;
  await readPeer.mock.results[0]?.value;

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT host.test:443 HTTP/1.1\r\n\r\n');

  await expect(next.reply).resolves.toStartWith('HTTP/1.1 502 Bad Gateway\r\n');
});

test('it frees the place of a refused guest that sent bytes after its head', async () => {
  const ctx = setupTest();
  const resolving = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const onClose = mock<() => void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: async () => {
      resolving.resolve();

      await written.promise;

      throw new Error('no such host');
    },
    maxConnectionsPerLease: 1,
  });

  ctx.stack.defer(() => front.stop());

  front.server.once('connection', (socket: Socket) => {
    socket.once('close', onClose);
  });

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  first.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await resolving.promise;

  first.write('early');
  written.resolve();

  await expect(first.reply).resolves.toEndWith('connection: close\r\n\r\nno such host\n');

  await waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await expect(next.reply).resolves.toStartWith('HTTP/1.1 502 Bad Gateway\r\n');
});

test('it closes the socket of a guest it turned away at the connection cap', async () => {
  const ctx = setupTest();
  const onClose = mock<() => void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    maxConnectionsPerLease: 0,
  });

  ctx.stack.defer(() => front.stop());

  front.server.once('connection', (socket: Socket) => {
    socket.once('close', onClose);
  });

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await expect(guest.reply).resolves.toEndWith(
    '\r\n\r\ntoo many broker connections from this imp\n',
  );

  await waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

test('it cuts off a refused guest that keeps its socket open past 5 seconds', async () => {
  const ctx = setupTest();

  const deadline = new AbortController();

  const startDeadline = mock<(durationMs: number) => AbortSignal>(() => deadline.signal);
  const onClose = mock<() => void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    startDeadline,
    maxConnectionsPerLease: 0,
  });

  ctx.stack.defer(() => front.stop());

  front.server.once('connection', (socket: Socket) => {
    socket.once('close', onClose);
  });

  // allowHalfOpen keeps this side open after the front ends its own
  const guest = createConnection({
    host: '127.0.0.1',
    port: front.port,
    localAddress: '127.0.0.2',
    allowHalfOpen: true,
  });

  ctx.stack.defer(() => {
    guest.destroy();
  });

  const chunks: Buffer[] = [];

  guest.on('error', () => {});

  guest.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });

  await once(guest, 'end');

  expect(Buffer.concat(chunks).toString()).toEndWith(
    '\r\n\r\ntoo many broker connections from this imp\n',
  );

  deadline.abort();

  await waitFor(() => {
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  expect(startDeadline).toHaveBeenCalledExactlyOnceWith(5000);
});

test('it closes the connection to the tunnel target when the guest is cut off as the target connects', async () => {
  const ctx = setupTest();

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const relayClosed = Promise.withResolvers<string>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address) => {
      const upstream = createConnection({ host: address, port: target.port });

      upstream.once('connect', () => {
        ignoreRejection(
          front.closeTunnels('imp-0', { mode: 'none', allow: [] }),
          'a public policy alone has a check that can fail',
        );
      });

      upstream.once('close', () => {
        relayClosed.resolve('closed');
      });

      return upstream;
    },
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await expect(relayClosed.promise).resolves.toBe('closed');
});

test('it closes a tunnel to an address that a new tunnel of a public imp may not reach', async () => {
  const ctx = setupTest();

  const far = await startStubEchoServer(ctx.stack);

  const resolve = mock<BrokerFrontDeps['resolveTunnelTarget']>();

  resolve.mockResolvedValueOnce('93.184.215.14');
  resolve.mockResolvedValueOnce(buildRefused('FORBIDDEN', 'the host reaches it by tailscale0'));

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: resolve,
    dialTunnel: () => createConnection({ host: '127.0.0.1', port: far.port }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT example.org:22 HTTP/1.1\r\n\r\n');

  await waitFor(() => {
    expect(guest.listReceived()).toHaveLength(1);
  });

  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });

  await guest.reply;

  expect(resolve.mock.calls).toStrictEqual([
    ['example.org', 'open'],
    ['93.184.215.14', 'public'],
  ]);
});

test('it keeps a tunnel that a public imp may open, and checks its address once', async () => {
  const ctx = setupTest();

  const far = await startStubEchoServer(ctx.stack);

  const resolve = mock<BrokerFrontDeps['resolveTunnelTarget']>(() =>
    Promise.resolve('93.184.215.14'),
  );

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: resolve,
    dialTunnel: () => createConnection({ host: '127.0.0.1', port: far.port }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT example.org:22 HTTP/1.1\r\n\r\n');

  await waitFor(() => {
    expect(guest.listReceived()).toHaveLength(1);
  });

  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });
  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });

  guest.write('still here');

  await waitFor(() => {
    expect(guest.listReceived().at(-1)).toBe('still here');
  });

  expect(resolve.mock.calls).toStrictEqual([
    ['example.org', 'open'],
    ['93.184.215.14', 'public'],
  ]);
});

test('it checks the address of a tunnel again when the imp was open since the last check', async () => {
  const ctx = setupTest();

  const far = await startStubEchoServer(ctx.stack);

  const resolve = mock<BrokerFrontDeps['resolveTunnelTarget']>();

  resolve.mockResolvedValueOnce('93.184.215.14');
  resolve.mockResolvedValueOnce('93.184.215.14');
  resolve.mockResolvedValueOnce(buildRefused('FORBIDDEN', 'the host reaches it by tailscale0'));

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: resolve,
    dialTunnel: () => createConnection({ host: '127.0.0.1', port: far.port }),
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT example.org:22 HTTP/1.1\r\n\r\n');

  await waitFor(() => {
    expect(guest.listReceived()).toHaveLength(1);
  });

  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });
  await front.closeTunnels('imp-0', { mode: 'open', allow: [] });
  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });

  await expect(guest.reply).resolves.toStartWith('HTTP/1.1 200');
});

test('it never dials an address that it looked up before the imp became public', async () => {
  const ctx = setupTest();
  const dialTunnel = mock<NonNullable<BrokerFrontDeps['dialTunnel']>>();
  const resolving = Promise.withResolvers<void>();
  const resolved = Promise.withResolvers<string>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => {
      resolving.resolve();

      return resolved.promise;
    },
    dialTunnel,
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT example.org:22 HTTP/1.1\r\n\r\n');

  await resolving.promise;

  await front.closeTunnels('imp-0', { mode: 'public', allow: [] });

  resolved.resolve('93.184.215.14');

  await expect(guest.reply).resolves.toStartWith('HTTP/1.1 403 Forbidden');

  expect(dialTunnel).not.toHaveBeenCalled();
});

test('it closes the connection to the tunnel target when the guest ends as the target connects', async () => {
  const ctx = setupTest();

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const accepted = Promise.withResolvers<Socket>();
  const relayClosed = Promise.withResolvers<string>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: async () => {
      guestSide.socket = await accepted.promise;

      return '127.0.0.1';
    },
    dialTunnel: (address) => {
      const upstream = createConnection({ host: address, port: target.port });

      upstream.once('connect', () => {
        guestSide.socket?.end();
      });

      upstream.once('close', () => {
        relayClosed.resolve('closed');
      });

      return upstream;
    },
  });

  const guestSide: { socket?: Socket } = {};

  ctx.stack.defer(() => front.stop());
  front.server.once('connection', accepted.resolve);

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await expect(relayClosed.promise).resolves.toBe('closed');
});

test('it sends the tunnel target what a guest wrote before it half-closed as the target resolved', async () => {
  const ctx = setupTest();

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const relayClosed = Promise.withResolvers<string>();
  const resolving = Promise.withResolvers<void>();
  const halfClosed = Promise.withResolvers<void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: async () => {
      resolving.resolve();

      await halfClosed.promise;

      return '127.0.0.1';
    },
    dialTunnel: (address) => {
      const upstream = createConnection({ host: address, port: target.port });

      upstream.once('close', () => {
        relayClosed.resolve('closed');
      });

      return upstream;
    },
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await resolving.promise;

  guest.end('GET / HTTP/1.1\r\n\r\n');
  halfClosed.resolve();

  await expect(relayClosed.promise).resolves.toBe('closed');

  expect(target.received).toStrictEqual(['GET / HTTP/1.1\r\n\r\n']);
});

test('it opens the terminator of a granted host under the lease of its connection', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const openTerminator = mock<BrokerFrontDeps['openTerminator']>(() =>
    Promise.resolve(join(tmpdir(), 'no-such-terminator.sock')),
  );

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(true),
    openTerminator,
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  first.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  await first.reply;

  guests.replaceLease(0, 'imp-1');

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT api.github.com:443 HTTP/1.1\r\n\r\n');

  await next.reply;

  expect(openTerminator.mock.calls.map(([key]) => key)).toStrictEqual([
    {
      leaseId: 'lease-0-0',
      impId: 'imp-1',
      host: 'api.github.com',
    },
    {
      leaseId: 'lease-0-1',
      impId: 'imp-1',
      host: 'api.github.com',
    },
  ]);
});

test.each([
  ['a resolved target', () => Promise.resolve('127.0.0.1')],
  [
    'a refused target',
    () =>
      Promise.resolve(
        buildRefused('FORBIDDEN', 'host.test resolves to 10.0.0.1, which a tunnel may not reach'),
      ),
  ],
  ['a failed lookup', () => Promise.reject(new Error('lookup failed'))],
])(
  'it closes a connection whose lease retires while its target resolves, with no reply for %s',
  async (_name, resolveTarget) => {
    const ctx = setupTest();
    const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
    const recordAudit = mock<BrokerFrontDeps['recordAudit']>();
    const dialTunnel = mock<NonNullable<BrokerFrontDeps['dialTunnel']>>();

    const front = await startBrokerFront(claimFreePorts(1).take(), {
      now: Date.now,
      log: buildImpdLog('broker'),
      isTunnelAllowed,
      ...guests.deps,
      recordAudit,
      readPeer: () =>
        Promise.resolve({
          id: 'imp-0',
          name: 'dev',
          project: null,
          owner: null,
          labels: {},
          egress: { mode: 'open', allow: [] },
        }),
      isGranted: () => Promise.resolve(false),
      openTerminator: () => Promise.reject(new Error('no terminator in this test')),
      resolveTunnelTarget: () => {
        guests.retireLease(0);

        return resolveTarget();
      },
      dialTunnel,
    });

    ctx.stack.defer(() => front.stop());

    const guest = await startStubBrokerGuestSocket(ctx.stack, {
      port: front.port,
      address: '127.0.0.2',
    });

    guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

    const reply = await guest.reply;

    expect(reply).toBe('');
    expect(dialTunnel).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  },
);

test('it closes a connection whose lease retires before its malformed head arrives, with no reply and no audit row', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();
  const reading = Promise.withResolvers<void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    startDeadline: () => {
      reading.resolve();

      return new AbortController().signal;
    },
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await reading.promise;

  guests.retireLease(0);
  guest.write('CONNECT invalid HTTP/1.1\r\n\r\n');

  const reply = await guest.reply;

  expect(reply).toBe('');
  expect(recordAudit).not.toHaveBeenCalled();
});

test('it gives the next lease of a slot none of the connection cap of the last', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  // the first lease holds its one place with an established plain tunnel
  const established = Promise.withResolvers<void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address) => {
      const upstream = createConnection({ host: address, port: target.port });

      upstream.once('connect', established.resolve);

      return upstream;
    },
    maxConnectionsPerLease: 1,
  });

  ctx.stack.defer(() => front.stop());

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  first.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await established.promise;

  guests.replaceLease(0, 'imp-1');

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT host.test:22 HTTP/1.1\r\n\r\nGET / HTTP/1.1\r\nHost: host.test\r\n\r\n');

  await expect(next.reply).resolves.toBe(
    'HTTP/1.1 200 Connection Established\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\ntunnel',
  );
});

test('it records the refused audit row of the next lease of a slot under its own leaseId', async () => {
  const ctx = setupTest();
  const guests = createStubGuestNetwork({ subnet: '127.0.0.0/16' });
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...guests.deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'none', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const first = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  first.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await first.reply;

  guests.replaceLease(0, 'imp-1');

  const next = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  next.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await next.reply;

  expect(recordAudit.mock.calls.map(([, lease]) => lease.leaseId)).toStrictEqual([
    'lease-0-0',
    'lease-0-1',
  ]);
});

test('#closeGuest closes a connection of the imp whose head has not come, and keeps the one of another imp', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: (impID) =>
      Promise.resolve({
        id: impID,
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
  });

  ctx.stack.defer(() => front.stop());

  const other = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.6',
  });

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  // the kernel hands connections over in order, so impd has both once this one is answered
  const last = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  last.write('GET / HTTP/1.1\r\n\r\n');

  await last.reply;

  front.closeGuest('imp-0');

  const closed = await guest.reply;

  other.write('GET / HTTP/1.1\r\n\r\n');

  const kept = await other.reply;

  expect({ closed, kept }).toStrictEqual({
    closed: '',
    kept: expect.toStartWith('HTTP/1.1 405 Method Not Allowed'),
  });
});

test('#drainSource closes the established tunnel of the address and returns once the accept queue is read', async () => {
  const ctx = setupTest();

  const target = await startStubBrokerReplyTarget(ctx.stack, 'tunnel');

  const established = Promise.withResolvers<void>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () =>
      Promise.resolve({
        id: 'imp-0',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    dialTunnel: (address) => {
      const upstream = createConnection({ host: address, port: target.port });

      upstream.once('connect', established.resolve);

      return upstream;
    },
  });

  ctx.stack.defer(() => front.stop());

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\n');

  await established.promise;

  await front.drainSource('127.0.0.2');

  await expect(guest.reply).resolves.toBe('HTTP/1.1 200 Connection Established\r\n\r\n');
});

test('#drainSource fails when its deadline passes before the listener accepts the drain connection', async () => {
  const ctx = setupTest();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    now: Date.now,
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit: () => {},
    readPeer: () => Promise.resolve(undefined),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.resolve('127.0.0.1'),
    startDeadline: () => AbortSignal.abort(),
  });

  ctx.stack.defer(() => front.stop());

  await expect(front.drainSource('127.0.0.2')).rejects.toThrow(/in time/v);
});

test('it stamps a refused audit row with the time of the clock', async () => {
  const ctx = setupTest();
  const clock = createFakeClock({ startMs: Date.UTC(2030, 5, 1, 12) });
  const recordAudit = mock<BrokerFrontDeps['recordAudit']>();

  const front = await startBrokerFront(claimFreePorts(1).take(), {
    log: buildImpdLog('broker'),
    isTunnelAllowed,
    ...createStubGuestNetwork({ subnet: '127.0.0.0/16' }).deps,
    recordAudit,
    readPeer: () =>
      Promise.resolve({
        id: 'imp-1',
        name: 'dev',
        project: null,
        owner: null,
        labels: {},
        egress: { mode: 'open', allow: [] },
      }),
    isGranted: () => Promise.resolve(false),
    openTerminator: () => Promise.reject(new Error('no terminator in this test')),
    resolveTunnelTarget: () => Promise.reject(new Error('no tunnel in this test')),
    maxConnectionsPerLease: 1,
    now: clock.now,
  });

  ctx.stack.defer(() => front.stop());

  await startStubBrokerGuestSocket(ctx.stack, { port: front.port, address: '127.0.0.2' });

  const second = await startStubBrokerGuestSocket(ctx.stack, {
    port: front.port,
    address: '127.0.0.2',
  });

  await second.reply;

  expect(recordAudit.mock.calls.map(([entry]) => entry.at)).toStrictEqual([
    new Date(Date.UTC(2030, 5, 1, 12)),
  ]);
});
