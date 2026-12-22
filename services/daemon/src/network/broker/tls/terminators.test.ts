import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { loadOrCreateBrokerCa } from './broker-ca';
import type { LeafCertificate } from './broker-ca';
import { createTerminators } from './terminators';
import type { TerminatorDeps, TerminatorKey } from './terminators';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-term-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const ca = await loadOrCreateBrokerCa(join(directory, 'ca'), Date.now);

  return { directoryPath: directory, ca, stack };
}

test('it serves the handler for its pair over TLS on the socket it opens', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: (key) => () => Promise.resolve(new Response(`${key.impId} ${key.host}`)),
  });

  ctx.stack.defer(() => terminators.stop());

  const socket = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const response = await fetch('https://api.github.com/x', {
    unix: socket,
    tls: { ca: [ctx.ca.certPem] },
  });

  const text = await response.text();

  expect(text).toBe('imp-1 api.github.com');
});

test('it removes the sockets an earlier run left', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.directoryPath, 'run'));
  writeFileSync(join(ctx.directoryPath, 'run', '1.sock'), '');

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  expect(readdirSync(join(ctx.directoryPath, 'run'))).toStrictEqual([]);
});

test('it makes the socket directory owner-only', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  expect(statSync(join(ctx.directoryPath, 'run')).mode & 0o777).toBe(0o700);
});

test('it starts one server for a pair opened twice at once', async () => {
  const ctx = await setupTest();

  const issueLeaf = mock(ctx.ca.issueLeaf);

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const sockets = await Promise.all([
    terminators.open({
      leaseId: 'lease-1',
      impId: 'imp-1',
      impName: 'dev',
      impProject: null,
      host: 'api.github.com',
    }),
    terminators.open({
      leaseId: 'lease-1',
      impId: 'imp-1',
      impName: 'dev',
      impProject: null,
      host: 'api.github.com',
    }),
  ]);

  expect(sockets[1]).toBe(sockets[0]);
  expect(issueLeaf).toHaveBeenCalledOnce();
});

test('it starts a server for each pair', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const sockets = await Promise.all([
    terminators.open({
      leaseId: 'lease-1',
      impId: 'imp-1',
      impName: 'dev',
      impProject: null,
      host: 'api.github.com',
    }),
    terminators.open({
      leaseId: 'lease-2',
      impId: 'imp-2',
      impName: 'ops',
      impProject: null,
      host: 'api.github.com',
    }),
  ]);

  expect(sockets[0]).not.toBe(sockets[1]);
});

test('it starts a server again for a pair whose start failed', async () => {
  const ctx = await setupTest();

  const issueLeaf = mock(ctx.ca.issueLeaf);

  issueLeaf.mockImplementationOnce(() => Promise.reject(new Error('no key')));

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  await Promise.allSettled([
    terminators.open({
      leaseId: 'lease-1',
      impId: 'imp-1',
      impName: 'dev',
      impProject: null,
      host: 'api.github.com',
    }),
  ]);

  const socket = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  expect(existsSync(socket)).toBeTrue();
  expect(issueLeaf).toHaveBeenCalledTimes(2);
});

test('it rejects an open whose server cannot start', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: () => Promise.reject(new Error('no key')),
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  await expect(
    terminators.open({
      leaseId: 'lease-1',
      impId: 'imp-1',
      impName: 'dev',
      impProject: null,
      host: 'api.github.com',
    }),
  ).rejects.toThrowWithMessage(Error, 'no key');
});

test('it stops the server of a pair the prune does not keep', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const kept = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const dropped = await terminators.open({
    leaseId: 'lease-2',
    impId: 'imp-2',
    impName: 'ops',
    impProject: null,
    host: 'api.github.com',
  });

  await terminators.prune((key: TerminatorKey) => key.impId === 'imp-1');

  expect(existsSync(kept)).toBeTrue();
  expect(existsSync(dropped)).toBeFalse();
});

test('it serves the next lease of an imp from a server of its own, and a prune of the first leaves it', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const first = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const next = await terminators.open({
    leaseId: 'lease-2',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  await terminators.prune((key: TerminatorKey) => key.leaseId !== 'lease-1');

  expect(next).not.toBe(first);
  expect(existsSync(first)).toBeFalse();
  expect(existsSync(next)).toBeTrue();
});

test('it waits for a request in flight on a dropped pair before the prune returns', async () => {
  const ctx = await setupTest();

  const arrived = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => async () => {
      arrived.resolve();

      await finish.promise;

      return new Response('late');
    },
  });

  ctx.stack.defer(() => terminators.stop());

  const socket = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const request = (async () => {
    const response = await fetch('https://api.github.com/x', {
      unix: socket,
      tls: { ca: [ctx.ca.certPem] },
    });

    return response.text();
  })();

  await arrived.promise;

  const state = { pruned: false };

  const pruning = (async () => {
    await terminators.prune(() => false);

    state.pruned = true;
  })();

  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  const prunedWhileInFlight = state.pruned;

  finish.resolve();

  await pruning;

  const text = await request;

  expect([prunedWhileInFlight, text]).toStrictEqual([false, 'late']);
});

test('it keeps the server of a pair the prune keeps', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const before = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  await terminators.prune(() => true);

  const after = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  expect(after).toBe(before);
});

test('it issues a new leaf for a kept pair whose leaf is due', async () => {
  const ctx = await setupTest();

  const issued: LeafCertificate[] = [];

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: async (host) => {
      const leaf = await ctx.ca.issueLeaf(host);

      issued.push(leaf);

      return leaf;
    },
    isLeafDue: (leaf) => leaf === issued[0],
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  const before = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  await terminators.prune(() => true);

  const after = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  expect(after).not.toBe(before);
  expect(issued).toHaveLength(2);
  expect(existsSync(before)).toBeFalse();
});

test('it removes the socket directory when it stops', async () => {
  const ctx = await setupTest();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler: () => () => Promise.resolve(new Response('ok')),
  });

  ctx.stack.defer(() => terminators.stop());

  await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  await terminators.stop();

  expect(existsSync(join(ctx.directoryPath, 'run'))).toBeFalse();
});

test('it closes the live connections of a pair the prune does not keep', async () => {
  const ctx = await setupTest();

  const createHandler = mock<TerminatorDeps['createHandler']>(
    () => () => Promise.resolve(new Response('ok')),
  );

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler,
  });

  ctx.stack.defer(() => terminators.stop());

  await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const connections = createHandler.mock.calls[0]?.[1];

  invariant(connections);

  const close = mock(() => {});

  connections.track(close);

  await terminators.prune(() => false);

  expect(close).toHaveBeenCalledOnce();
});

test('it leaves the live connections of a kept pair open when its leaf is renewed', async () => {
  const ctx = await setupTest();

  const createHandler = mock<TerminatorDeps['createHandler']>(
    () => () => Promise.resolve(new Response('ok')),
  );

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => true,
    createHandler,
  });

  ctx.stack.defer(() => terminators.stop());

  await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const connections = createHandler.mock.calls[0]?.[1];

  invariant(connections);

  const close = mock(() => {});

  connections.track(close);

  await terminators.prune(() => true);

  expect(close).not.toHaveBeenCalled();
});

test('it closes a connection on a server a new leaf replaced once the prune drops its pair', async () => {
  const ctx = await setupTest();

  const createHandler = mock<TerminatorDeps['createHandler']>(
    () => () => Promise.resolve(new Response('ok')),
  );

  const isDue = { value: true };

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => isDue.value,
    createHandler,
  });

  ctx.stack.defer(() => terminators.stop());

  await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const connections = createHandler.mock.calls[0]?.[1];

  invariant(connections);

  const close = mock(() => {});

  connections.track(close);

  await terminators.prune(() => true);

  isDue.value = false;

  await terminators.prune(() => false);

  expect(close).toHaveBeenCalledOnce();
});

test('it leaves a connection that ended out of the prune', async () => {
  const ctx = await setupTest();

  const createHandler = mock<TerminatorDeps['createHandler']>(
    () => () => Promise.resolve(new Response('ok')),
  );

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => false,
    createHandler,
  });

  ctx.stack.defer(() => terminators.stop());

  await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const connections = createHandler.mock.calls[0]?.[1];

  invariant(connections);

  const close = mock(() => {});
  const untrack = connections.track(close);

  untrack();

  await terminators.prune(() => false);

  expect(close).not.toHaveBeenCalled();
});

test('it warns of a replaced server whose socket it cannot delete, and still cuts its requests when it stops', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();
  const arrived = Promise.withResolvers<void>();

  const terminators = createTerminators({
    socketDir: join(ctx.directoryPath, 'run'),
    issueLeaf: ctx.ca.issueLeaf,
    isLeafDue: () => true,
    createHandler: () => () => {
      arrived.resolve();

      return new Promise<Response>(() => {});
    },
  });

  const socket = await terminators.open({
    leaseId: 'lease-1',
    impId: 'imp-1',
    impName: 'dev',
    impProject: null,
    host: 'api.github.com',
  });

  const request = fetch('https://api.github.com/x', {
    unix: socket,
    tls: { ca: [ctx.ca.certPem] },
  });

  await arrived.promise;

  // a folder in the place of the socket fails its delete
  rmSync(socket);
  mkdirSync(socket);

  await terminators.prune(() => true);

  // one turn of the event loop, in which a server that is no longer tracked would be let go
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  rmSync(socket, { recursive: true });

  await terminators.stop();

  await expect(request).toReject();

  await waitFor(() => {
    expect(logs).toStrictEqual([
      expect.toStartWith('WARNING impd.broker could not retire the listener for api.github.com: '),
    ]);
  });
});
