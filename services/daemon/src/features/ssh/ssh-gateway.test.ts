import { expect, mock, onTestFinished, test } from 'bun:test';
import { chmodSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { readNextDelayMs } from '@impz/shared/test-utils/read-next-delay-ms';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { Client, utils } from 'ssh2';
import type { PublicKeyAuthMethod } from 'ssh2';
import invariant from 'tiny-invariant';
import type { Principal } from '../../api/types';
import { createTransactions } from '../../core/tables/create-transactions';
import { buildRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import { createSshDeps } from '../../impd/create-ssh-deps';
import { CREDENTIAL_TOOLS } from '../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { requireAnswer } from '../../impd/require-answer';
import { requireLiveCredential } from '../../impd/require-live-credential';
import { createAuthorizedKeys } from '../../platform/ssh/authorized-keys';
import type { AuthorizedKeys } from '../../platform/ssh/authorized-keys';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { createRevocations } from '../../services/access/auth/revocations';
import { loadTokenStore } from '../../services/access/auth/token-store';
import { createCallerChecks } from '../../services/access/create-caller-checks';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { createToken } from '../../test-utils/identity/create-token';
import { buildMockCoreImp } from '../../test-utils/imps/build-mock-core-imp';
import { startStubSilentTcpProxy } from '../../test-utils/network/start-stub-silent-tcp-proxy';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { createTestBackground } from '../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { openSshChannel } from '../../test-utils/surface/open-ssh-channel';
import { openSshClient } from '../../test-utils/surface/open-ssh-client';
import { sendSshRequest } from '../../test-utils/surface/send-ssh-request';
import { startStubSshAgent } from '../../test-utils/vm/start-stub-ssh-agent';
import { MAX_AGENT_CHANNELS } from './agent-forwarding';
import { DEFAULT_LIMITS, startSshGateway } from './ssh-gateway';
import type { SshGatewayDeps } from './ssh-gateway';
import { buildStubSshBackend } from './test-utils/build-stub-ssh-backend';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-ssh-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  chmodSync(directory, 0o700);

  const keysPath = join(directory, 'authorized_keys');
  const logs = captureImpdLogs();

  const database = await createTestDatabase();

  const db = database.db;
  const transactions = createTransactions(db);
  const ssh = buildStubSshBackend(transactions);
  const authorizedKeys = createAuthorizedKeys(keysPath);
  const revocations = createRevocations();

  const tokens = await loadTokenStore({
    tools: CREDENTIAL_TOOLS,
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    storage: await openStandaloneAccessTables(db),
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: revocations.revoke,
    isFileKey: authorizedKeys.probeListed,
  });

  const checks = createCallerChecks({
    readCredential: (trx, principal, nowMs) =>
      requireLiveCredential(transactions.read(trx), principal, nowMs),
    now: Date.now,
  });

  const answerUnexpected = mock(() => Promise.reject(new Error('Unexpected open.')));

  const createDeps = (keysFile: AuthorizedKeys | null): SshGatewayDeps => {
    const deps = createSshDeps(
      { imps: { readImpByRef: answerUnexpected } },
      { background: createTestBackground(), clock: { now: Date.now, schedule: () => () => {} } },
      {
        clients: {
          access: { ...checks, recordCall: () => {} },
          openProgram: answerUnexpected,
          checkStoredImp: ssh.backend.checkStoredImp,
        },
        runtime: {
          openGuest: answerUnexpected,
          findPaths: () => {
            throw new Error('Unexpected read of the files of an imp.');
          },
        },
        keys: { tokens, authorizedKeys: keysFile, revocations, hostId: 'test' },
      },
    );

    return { ...deps, ...ssh.backend, hostKey: generateEd25519Key().private };
  };

  const deps = createDeps(authorizedKeys);

  const gateway = await startSshGateway(deps, 0, '127.0.0.1');

  onTestFinished(() => gateway.stop());

  return { ssh, gateway, deps, createDeps, logs, keysPath, tokens, revocations };
}

test('it returns an exec command’s output and exit status', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'stdout', data: new TextEncoder().encode('hi\n') });
    run.emit({ type: 'stderr', data: new TextEncoder().encode('err\n') });
    run.emit({ type: 'exit', code: 3, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('echo hi; echo err >&2; exit 3', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    stdout: 'hi\n',
    stderr: 'err\n',
    code: 3,
    signal: null,
  });
});

test('it runs an exec command with sh -c and no tty', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('echo hi', done);
  });

  await opened.result;

  expect(ctx.ssh.execs[0]?.start).toMatchObject({
    kind: 'program',
    request: { argv: ['/bin/sh', '-c', 'echo hi'], tty: false },
  });
});

test('it sets SSH_CONNECTION and SSH_CLIENT to the client’s and the gateway’s addresses', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('env', done);
  });

  await opened.result;

  const port = String(ctx.gateway.port);

  expect(ctx.ssh.execs[0]?.env).toIncludeAllMembers([
    expect.stringMatching(
      new RegExp(`^SSH_CONNECTION=127\\.0\\.0\\.1 \\d+ 127\\.0\\.0\\.1 ${port}$`, 'v'),
    ),
    expect.stringMatching(new RegExp(`^SSH_CLIENT=127\\.0\\.0\\.1 \\d+ ${port}$`, 'v')),
  ]);
});

test('it counts a login as ssh activity on the imp until the client leaves', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const whileConnected = ctx.ssh.tracker.count(imp.id, 'ssh');

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.tracker.count(imp.id, 'ssh')).toBe(0);
  });

  expect(whileConnected).toBe(1);
});

test('it passes stdin to the program and closes it at the client’s EOF', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('cat', done);
  });

  opened.channel.end('some input');

  await waitFor(() => {
    expect(ctx.ssh.execs[0]?.stdin).toStrictEqual(['some input', '<eof>']);
  });
});

test('it ends a program whose client leaves with a backlog of unread stdout', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('yes', done);
  });

  await waitFor(() => {
    expect(ctx.ssh.execs).toHaveLength(1);
  });

  opened.channel.pause();
  opened.channel.stderr.pause();

  // more than ssh2's 2 MiB window, so the gateway still holds the rest when the client leaves
  ctx.ssh.execs[0]?.emit({ type: 'stdout', data: new Uint8Array(5 * 1024 * 1024) });

  await waitFor(() => {
    expect(opened.channel.readableLength).toBeGreaterThan(1024 * 1024);
  });

  ctx.ssh.execs[0]?.emit({ type: 'stdout', data: new TextEncoder().encode('y\n') });
  client.end();

  await waitFor(() => {
    expect(ctx.ssh.activity).toHaveLength(3);
  });
});

test('it ends a program whose client leaves with a backlog of unread stderr', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('yes', done);
  });

  await waitFor(() => {
    expect(ctx.ssh.execs).toHaveLength(1);
  });

  opened.channel.pause();
  opened.channel.stderr.pause();

  // more than ssh2's 2 MiB window, so the gateway still holds the rest when the client leaves
  ctx.ssh.execs[0]?.emit({ type: 'stderr', data: new Uint8Array(5 * 1024 * 1024) });

  await waitFor(() => {
    expect(opened.channel.stderr.readableLength).toBeGreaterThan(1024 * 1024);
  });

  ctx.ssh.execs[0]?.emit({ type: 'stderr', data: new TextEncoder().encode('y\n') });
  client.end();

  await waitFor(() => {
    expect(ctx.ssh.activity).toHaveLength(3);
  });
});

test('it gives a signed login to a hidden imp the same refusal as an absent imp', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    project: null,
    name: 'dev',
    claim: {
      ownerMay: 'keep',
      isHidden: true,
      refusal: { kind: 'refused', code: 'MOVING', message: 'Held by another operation.' },
    },
  });

  const key = generateEd25519Key();

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const login = {
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  };

  await expect(openSshClient(login)).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  ctx.ssh.putImp(imp);

  await expect(openSshClient(login)).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.wakes).toStrictEqual([]);
  expect(ctx.ssh.tracker.count(imp.id)).toBe(0);
});

test('it refuses a key that authorized_keys does not list', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${generateEd25519Key().public}\n`, { mode: 0o600 });

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: generateEd25519Key().private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it never wakes the imp for a refused login', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${generateEd25519Key().public}\n`, { mode: 0o600 });

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: generateEd25519Key().private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.wakes).toStrictEqual([]);
});

test('it never counts a refused login as activity on the imp', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${generateEd25519Key().public}\n`, { mode: 0o600 });

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: generateEd25519Key().private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.tracker.count(imp.id)).toBe(0);
});

test('it refuses a password login', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });

  ctx.ssh.putImp(imp);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    password: 'secret',
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it refuses a listed key whose signature does not verify', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const listed = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${listed.public}\n`, { mode: 0o600 });

  const listedKey = utils.parseKey(listed.public);
  const signer = utils.parseKey(generateEd25519Key().private);

  if (listedKey instanceof Error || signer instanceof Error) {
    throw new TypeError('a generated key did not parse');
  }

  // ssh2 signs with the signer's private key and sends the listed blob.
  const forged = new Proxy(signer, {
    get: (target, property, receiver): unknown =>
      property === 'getPublicSSH'
        ? () => listedKey.getPublicSSH()
        : Reflect.get(target, property, receiver),
  });

  const method: PublicKeyAuthMethod = { type: 'publickey', username: imp.name, key: forged };

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    authHandler: [method],
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.wakes).toStrictEqual([]);
});

test('it logs and refuses a login whose imp lookup fails', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.findError = new Error('database is locked');

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.logs).toContain('WARNING impd.ssh login check failed: database is locked');
});

test('it keeps OpenSSH’s login limits and drops a silent client after about 45 s by default', () => {
  expect(DEFAULT_LIMITS).toStrictEqual({
    authTimeoutMs: 30_000,
    maxUnauthenticated: 32,
    maxAuthFailures: 6,
    keepaliveIntervalMs: 15_000,
    keepaliveCountMax: 3,
  });
});

test('it drops a connection at once past 32 pending logins by default', async () => {
  const ctx = await setupTest();

  const pending = await Promise.all(
    Array.from({ length: 32 }, async () => {
      const greeted = Promise.withResolvers<void>();
      const socket = createConnection({ host: '127.0.0.1', port: ctx.gateway.port });

      onTestFinished(() => {
        socket.destroy();
      });

      socket.once('data', () => {
        greeted.resolve();
      });

      await greeted.promise;

      return socket;
    }),
  );

  const closed = Promise.withResolvers<void>();
  const received: string[] = [];
  const extra = createConnection({ host: '127.0.0.1', port: ctx.gateway.port });

  onTestFinished(() => {
    extra.destroy();
  });

  extra.on('error', () => {});

  extra.on('data', (data: Buffer) => {
    received.push(data.toString());
  });

  extra.once('close', closed.resolve);

  await closed.promise;

  expect(received).toStrictEqual([]);
  expect(pending.filter((socket) => socket.destroyed)).toStrictEqual([]);
});

test('it drops a client that does not log in within the auth timeout', async () => {
  const ctx = await setupTest();

  const clock = createFakeClock();

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { authTimeoutMs: 50 }, schedule: clock.schedule },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const closed = Promise.withResolvers<void>();
  const socket = createConnection({ host: '127.0.0.1', port: gateway.port });

  onTestFinished(() => {
    socket.destroy();
  });

  socket.on('error', () => {});
  socket.once('close', closed.resolve);
  socket.resume();

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
    expect(readNextDelayMs(clock)).toBe(50);
  });

  fireNextTimer(clock);

  await closed.promise;

  expect(socket.destroyed).toBeTrue();
});

test('it keeps a client that has not logged in while its auth timeout is pending', async () => {
  const ctx = await setupTest();

  const clock = createFakeClock();

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { authTimeoutMs: 50 }, schedule: clock.schedule },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const greeted = Promise.withResolvers<void>();
  const socket = createConnection({ host: '127.0.0.1', port: gateway.port });

  onTestFinished(() => {
    socket.destroy();
  });

  socket.on('error', () => {});

  socket.once('data', () => {
    greeted.resolve();
  });

  await greeted.promise;

  await waitFor(() => {
    expect(clock.countPending()).toBe(1);
    expect(readNextDelayMs(clock)).toBe(50);
  });

  expect(socket.destroyed).toBeFalse();
});

test('it frees the pending slot of a client that logs in, and keeps it past the auth timeout', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const clock = createFakeClock();

  const gateway = await startSshGateway(
    {
      ...ctx.deps,
      limits: { authTimeoutMs: 1000, maxUnauthenticated: 1 },
      schedule: clock.schedule,
    },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const client = await openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const greeted = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const second = createConnection({ host: '127.0.0.1', port: gateway.port });

  onTestFinished(() => {
    second.destroy();
  });

  second.on('error', () => {});

  second.once('data', () => {
    greeted.resolve();
  });

  second.once('close', closed.resolve);

  await greeted.promise;

  fireNextTimer(clock);

  await closed.promise;

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0, signal: null });
});

test('it drops a connection at once while the pending logins are at the cap', async () => {
  const ctx = await setupTest();

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { maxUnauthenticated: 1 } },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const greeted = Promise.withResolvers<void>();
  const first = createConnection({ host: '127.0.0.1', port: gateway.port });

  onTestFinished(() => {
    first.destroy();
  });

  first.once('data', () => {
    greeted.resolve();
  });

  await greeted.promise;

  const closed = Promise.withResolvers<void>();
  const received: string[] = [];
  const second = createConnection({ host: '127.0.0.1', port: gateway.port });

  onTestFinished(() => {
    second.destroy();
  });

  second.on('error', () => {});

  second.on('data', (data: Buffer) => {
    received.push(data.toString());
  });

  second.once('close', closed.resolve);

  await closed.promise;

  expect(received).toStrictEqual([]);
  expect(first.destroyed).toBeFalse();
});

test('it drops a connection after the cap of rejected logins', async () => {
  const ctx = await setupTest();

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { maxAuthFailures: 2 } },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const key = generateEd25519Key();
  const closed = Promise.withResolvers<void>();
  const attempts: (() => void)[] = [];

  const client = new Client();

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  onTestFinished(() => {
    client.end();
  });

  client.on('error', () => {});
  client.once('close', closed.resolve);

  client.connect({
    host: '127.0.0.1',
    port: gateway.port,
    username: 'nowhere',
    authHandler: (_methods, _partial, next) => {
      attempts.push(() => {
        next({ type: 'publickey', username: 'nowhere', key: key.private });
      });
    },
  });

  const first = await waitFor(() => {
    const [attempt] = attempts;

    invariant(attempt);

    return attempt;
  });

  first();

  const second = await waitFor(() => {
    const [, attempt] = attempts;

    invariant(attempt);

    return attempt;
  });

  second();

  await closed.promise;

  expect(ctx.ssh.stub.lookups).toBe(2);
});

test('it drops a logged-in client that stops answering keepalives', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { keepaliveIntervalMs: 20, keepaliveCountMax: 2 } },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const proxy = await startStubSilentTcpProxy(gateway.port);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: proxy.port,
    username: imp.name,
    privateKey: key.private,
  });

  const closed = Promise.withResolvers<void>();

  client.on('error', () => {});
  client.once('close', closed.resolve);
  proxy.silence();

  await closed.promise;

  await waitFor(() => {
    expect(ctx.ssh.tracker.count(imp.id, 'ssh')).toBe(0);
  });

  expect(proxy.readDropped()).toBeGreaterThan(0);
});

test('it keeps a logged-in client that answers keepalives', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const gateway = await startSshGateway(
    { ...ctx.deps, limits: { keepaliveIntervalMs: 20, keepaliveCountMax: 2 } },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const proxy = await startStubSilentTcpProxy(gateway.port);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: proxy.port,
    username: imp.name,
    privateKey: key.private,
  });

  const link = { isClosed: false };

  client.on('error', () => {});

  client.once('close', () => {
    link.isClosed = true;
  });

  const loggedIn = proxy.readPassedChunks();

  await waitFor(() => {
    expect(proxy.readPassedChunks() - loggedIn).toBeGreaterThanOrEqual(4);
  });

  expect(link.isClosed).toBe(false);
  expect(ctx.ssh.tracker.count(imp.id, 'ssh')).toBe(1);
});

test('it wakes the imp once for a login that opens no channel', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.tracker.count(imp.id, 'ssh')).toBe(0);
  });

  expect(ctx.ssh.wakes).toHaveLength(1);
});

test('it wakes the imp for a login with the principal of that login as the caller', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.wakes).toHaveLength(1);
  });

  expect(ctx.ssh.wakes[0]?.principal.kind).toBe('ssh');
});

test('it logs how long the wake of a login took', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.wokeMs = 840;

  await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const logged = await waitFor(() => {
    const line = ctx.logs.find((message) => message.includes('woke'));

    invariant(line !== undefined);

    return line;
  });

  expect(logged).toBe('INFO impd.ssh imp=box woke in 840ms');
});

test('it records activity on the imp once a login woke it', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await waitFor(() => {
    expect(ctx.ssh.activity).toHaveLength(1);
  });

  expect(ctx.ssh.activity).toStrictEqual(['box']);
});

test('it records activity on the imp again when the client leaves', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await waitFor(() => {
    expect(ctx.ssh.activity).toHaveLength(1);
  });

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.activity).toHaveLength(2);
  });

  expect(ctx.ssh.activity).toStrictEqual(['box', 'box']);
});

test('it answers a channel with the failed wake’s error and exit status 255', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.wakeError = buildRefused(
    'RAM_BUDGET_EXCEEDED',
    'no room for box under the RAM budget',
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'imp: RAM_BUDGET_EXCEEDED: no room for box under the RAM budget\n',
    code: 255,
    signal: null,
  });
});

test('it runs no program when the wake fails', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.wakeError = buildRefused('RAM_BUDGET_EXCEEDED', 'no room');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it answers a channel to a moving imp with MOVING and exit status 255', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.wakeError = buildRefused('MOVING', 'box is moving between hosts; try again in 30 s');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'imp: MOVING: box is moving between hosts; try again in 30 s\n',
    code: 255,
    signal: null,
  });

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it gives a shell a pty with the size and TERM of the request', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await openSshChannel((done) => {
    client.shell({ cols: 120, rows: 40, term: 'xterm-kitty' }, done);
  });

  const run = await waitFor(() => {
    const [first] = ctx.ssh.execs;

    invariant(first);

    return first;
  });

  expect(run.start.request).toMatchObject({
    argv: ['/bin/sh', '-c', expect.any(String)],
    tty: true,
    cols: 120,
    rows: 40,
  });

  expect(run.env).toContain('TERM=xterm-kitty');
});

test('it passes a shell’s window change to the program', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.shell({ cols: 120, rows: 40, term: 'xterm' }, done);
  });

  await waitFor(() => {
    expect(ctx.ssh.execs).toHaveLength(1);
  });

  opened.channel.setWindow(50, 132, 0, 0);

  await waitFor(() => {
    expect(ctx.ssh.execs[0]?.resizes).toStrictEqual(['132x50']);
  });
});

test('it holds a shell’s input until the program drained what came before', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();
  const gate = Promise.withResolvers<void>();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.stdinGate = gate.promise;

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.shell({ cols: 120, rows: 40, term: 'xterm' }, done);
  });

  await waitFor(() => {
    expect(ctx.ssh.execs).toHaveLength(1);
  });

  opened.channel.write('first');

  await waitFor(() => {
    expect(ctx.ssh.execs[0]?.stdin).toStrictEqual(['first']);
  });

  opened.channel.write('second');
  opened.channel.setWindow(50, 132, 0, 0);

  await waitFor(() => {
    expect(ctx.ssh.execs[0]?.resizes).toStrictEqual(['132x50']);
  });

  const heldStdin = [...(ctx.ssh.execs[0]?.stdin ?? [])];

  gate.resolve();

  await waitFor(() => {
    expect(ctx.ssh.execs[0]?.stdin).toHaveLength(2);
  });

  expect(heldStdin).toStrictEqual(['first']);
  expect(ctx.ssh.execs[0]?.stdin).toStrictEqual(['first', 'second']);
});

test('it passes a shell’s signal to the program and its signal exit back', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.shell({ cols: 120, rows: 40, term: 'xterm' }, done);
  });

  const run = await waitFor(() => {
    const [first] = ctx.ssh.execs;

    invariant(first);

    return first;
  });

  opened.channel.signal('INT');

  await waitFor(() => {
    expect(run.signals).toStrictEqual([2]);
  });

  run.emit({ type: 'exit', code: 130, signal: 2 });

  // The wire says INT, and ssh2's client adds the SIG.
  const result = await opened.result;

  expect(result.signal).toBe('SIGINT');
});

// OpenSSH sends 0x0 when its own stdin is not a terminal, as with `ssh -tt`
// in a script.
test('it leaves the size of a pty with no size to the agent', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await openSshChannel((done) => {
    client.exec('tty', { pty: { cols: 0, rows: 0, term: 'xterm' } }, done);
  });

  const run = await waitFor(() => {
    const [first] = ctx.ssh.execs;

    invariant(first);

    return first;
  });

  expect(run.start.request).toStrictEqual({
    argv: ['/bin/sh', '-c', expect.any(String)],
    env: expect.toBeArray(),
    tty: true,
  });
});

test('it passes LANG and LC_* to the program’s env, and nothing else of the client’s', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('env', { env: { LANG: 'C.UTF-8', LC_ALL: 'C', DEPLOY_KEY: 'laptop-only' } }, done);
  });

  await opened.result;

  expect(ctx.ssh.execs[0]?.env).toStrictEqual([
    'LANG=C.UTF-8',
    'LC_ALL=C',
    expect.stringMatching(/^SSH_CONNECTION=/v),
    expect.stringMatching(/^SSH_CLIENT=/v),
  ]);
});

test('it runs sftp as the file server of the system drive', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await openSshChannel((done) => {
    client.subsys('sftp', done);
  });

  const run = await waitFor(() => {
    const [first] = ctx.ssh.execs;

    invariant(first);

    return first;
  });

  expect(run.start).toMatchObject({ kind: 'sftp', request: { tty: false } });
});

test('it tells an sftp client of an outdated agent to restart the imp', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.execError = buildRefused('AGENT_OUTDATED', 'stop and start the imp to update it');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.subsys('sftp', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'imp: AGENT_OUTDATED: stop and start the imp to update it\n',
    code: 255,
    signal: null,
  });
});

test('it carries several channels on one connection at once', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await Promise.all(
    ['one', 'two', 'three'].map((command) =>
      openSshChannel((done) => {
        client.exec(command, done);
      }),
    ),
  );

  await waitFor(() => {
    expect(ctx.ssh.execs).toHaveLength(3);
  });

  for (const run of ctx.ssh.execs) {
    run.emit({ type: 'stdout', data: new TextEncoder().encode(run.argv[2] ?? '') });
    run.emit({ type: 'exit', code: 0, signal: 0 });
  }

  const results = await Promise.all(opened.map((each) => each.result));

  expect(results.map((result) => result.stdout)).toIncludeSameMembers(['one', 'two', 'three']);
});

test.each([
  ['localhost', '127.0.0.1:8080'],
  ['127.0.0.1', '127.0.0.1:8080'],
  ['::1', '[::1]:8080'],
])('it dials a forward to %s at %s in the guest', async (host, address) => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, host, 8080, done);
  });

  opened.channel.end('request');

  await opened.result;

  expect(ctx.ssh.dials).toStrictEqual([
    { caller: expect.toBeObject(), target: { network: 'tcp', address }, input: ['request'] },
  ]);
});

test('it dials a forward with the principal of the login as the caller', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 8080, done);
  });

  opened.channel.end('request');

  await opened.result;

  expect(ctx.ssh.dials.map((dial) => dial.caller.principal.kind)).toStrictEqual(['ssh']);
});

test('it relays a forward both ways, with a half-close from each side', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 8080, done);
  });

  opened.channel.end('request');

  const result = await opened.result;

  expect(result.stdout).toBe('got request');
});

test('it prohibits a forward to a host other than the guest’s loopback', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, '172.30.0.2', 22, done);
  });

  // RFC 4254 5.1: administratively prohibited.
  await expect(forward).rejects.toMatchObject({ reason: 1 });

  expect(ctx.ssh.dials).toStrictEqual([]);
});

test('it fails the open of a forward whose dial is refused as connect failed', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.dialError = buildRefused('DIAL_FAILED', 'connection refused');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 9, done);
  });

  // RFC 4254 5.1: connect failed.
  await expect(forward).rejects.toMatchObject({ reason: 2 });
});

test('it dials a streamlocal forward at the unix socket in the guest', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.openssh_forwardOutStreamLocal('/run/app.sock', done);
  });

  opened.channel.end('ping');

  const result = await opened.result;

  expect(result.stdout).toBe('got ping');
  expect(ctx.ssh.dials[0]?.target).toStrictEqual({ network: 'unix', address: '/run/app.sock' });
});

test('it prohibits a streamlocal forward to impd’s sockets under /run/imp', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = openSshChannel((done) => {
    client.openssh_forwardOutStreamLocal('/run/imp/ssh-agent/ab/agent.sock', done);
  });

  await expect(forward).rejects.toMatchObject({ reason: 1 });

  expect(ctx.ssh.dials).toStrictEqual([]);
});

test('it ends every connection when it stops', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  await ctx.gateway.stop();

  await closed.promise;

  await waitFor(() => {
    expect(ctx.ssh.tracker.count(imp.id)).toBe(0);
  });
});

test('it logs in a key added to authorized_keys on the next login, without a restart', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  const [refused] = await Promise.allSettled([
    openSshClient({
      host: '127.0.0.1',
      port: ctx.gateway.port,
      username: imp.name,
      privateKey: key.private,
    }),
  ]);

  // An explicit new mtime, whatever the filesystem's clock granularity.
  const later = new Date(Date.now() + 60_000);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });
  utimesSync(ctx.keysPath, later, later);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const client = await login;

  expect(refused).toMatchObject({
    status: 'rejected',
    reason: { message: 'All configured authentication methods failed' },
  });

  expect(client).toBeInstanceOf(Client);
});

test('it refuses a key from an authorized_keys file that others can write', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });
  chmodSync(ctx.keysPath, 0o666);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.logs).toContain(
    `WARNING impd.ssh ${ctx.keysPath} is writable by group or others; no key can log in until it is not`,
  );
});

test('it names the guest agent socket of ssh -A in a command’s SSH_AUTH_SOCK', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await opened.result;

  expect(ctx.ssh.execs[0]?.env).toContain('SSH_AUTH_SOCK=/run/imp/ssh-agent/stub1/agent.sock');
});

test('it closes the guest agent socket without launching a command for a disconnected login', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();
  const gate = Promise.withResolvers<void>();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.listenGate = gate.promise;

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await waitFor(() => {
    expect(ctx.ssh.stub.listenCalls).toBe(1);
  });

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.tracker.count(imp.id, 'ssh')).toBe(0);
  });

  gate.resolve();

  await waitFor(() => {
    expect(ctx.ssh.listeners[0]?.state.closed).toBeTrue();
  });

  expect(ctx.ssh.execs).toBeEmpty();
});

test('it relays a guest client of the agent socket to the client’s agent and back', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await opened.result;

  ctx.ssh.listeners[0]?.connect(1);

  const accept = await waitFor(() => {
    const [first] = ctx.ssh.accepts;

    invariant(first);

    return first;
  });

  accept.send('list');

  await waitFor(() => {
    expect(accept.input.join('')).toBe('agent:list');
  });

  expect(accept).toMatchObject({ listener: 'stub1', id: 1 });
});

test('it closes the guest agent socket when the client leaves', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await opened.result;

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.listeners[0]?.state.closed).toBeTrue();
  });
});

test('it gives a connection without -A no agent socket', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  const env = ctx.ssh.execs[0]?.env;

  invariant(env);

  expect(env.join('\n')).not.toInclude('SSH_AUTH_SOCK=');
});

test('it gives sftp no agent socket, even with -A', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  await openSshChannel((done) => {
    client.subsys('sftp', done);
  });

  const run = await waitFor(() => {
    const [first] = ctx.ssh.execs;

    invariant(first);

    return first;
  });

  expect(run.env.join('\n')).not.toInclude('SSH_AUTH_SOCK=');
  expect(ctx.ssh.listeners).toStrictEqual([]);
});

test('it shares one guest agent socket between sessions that start together', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await Promise.all(
    ['one', 'two', 'three'].map((command) =>
      openSshChannel((done) => {
        client.exec(command, done);
      }),
    ),
  );

  await Promise.all(opened.map((each) => each.result));

  expect(ctx.ssh.listeners).toHaveLength(1);

  expect(ctx.ssh.execs).toSatisfyAll((run: (typeof ctx.ssh.execs)[number]) =>
    run.env.includes('SSH_AUTH_SOCK=/run/imp/ssh-agent/stub1/agent.sock'),
  );
});

test('it makes the guest agent socket again after it ended, as after a forced sleep', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const first = await openSshChannel((done) => {
    client.exec('one', done);
  });

  await first.result;

  ctx.ssh.listeners[0]?.end();

  await waitFor(() => {
    expect(ctx.ssh.listeners[0]?.state.closed).toBeTrue();
  });

  const second = await openSshChannel((done) => {
    client.exec('two', done);
  });

  await second.result;

  expect(ctx.ssh.execs[1]?.env).toContain('SSH_AUTH_SOCK=/run/imp/ssh-agent/stub2/agent.sock');
});

test('it gives a session in a new VM, after a wake, a new agent socket at once', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const first = await openSshChannel((done) => {
    client.exec('one', done);
  });

  await first.result;

  ctx.ssh.putImp({ ...imp, vmID: 'v_after_wake' });

  const second = await openSshChannel((done) => {
    client.exec('two', done);
  });

  await second.result;

  expect(ctx.ssh.listeners.map((listener) => listener.state.closed)).toStrictEqual([true, false]);
  expect(ctx.ssh.execs[1]?.env).toContain('SSH_AUTH_SOCK=/run/imp/ssh-agent/stub2/agent.sock');
});

// ssh2 refuses the agent channel when it cannot reach its agent.
test('it closes a guest agent client at once when the client refuses the agent channel', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const directory = await mkdtemp(join(tmpdir(), 'imp-no-agent-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: join(directory, 'agent.sock'),
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await opened.result;

  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts[0]?.state.closed).toBeTrue();
  });

  expect(ctx.ssh.accepts[0]?.input).toStrictEqual([]);
  expect(ctx.logs.join('\n')).toInclude('no agent channel to the client');
});

test('it closes the guest agent clients past the cap of agent channels', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'hold' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('flood', done);
  });

  await opened.result;

  const [listener] = ctx.ssh.listeners;

  invariant(listener);

  for (let id = 1; id <= MAX_AGENT_CHANNELS; id += 1) {
    listener.connect(id);
  }

  await waitFor(() => {
    expect(ctx.ssh.accepts).toHaveLength(MAX_AGENT_CHANNELS);
  });

  listener.connect(MAX_AGENT_CHANNELS + 1);

  await waitFor(() => {
    expect(ctx.ssh.accepts).toHaveLength(MAX_AGENT_CHANNELS + 1);
  });

  const closed = ctx.ssh.accepts.filter((each) => each.state.closed).map((each) => each.id);

  expect(closed).toStrictEqual([MAX_AGENT_CHANNELS + 1]);
});

test('it runs a command without the agent socket when the agent is outdated', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.listenError = buildRefused('AGENT_OUTDATED', 'stop and start the imp to update it');

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('git push', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'imp: no agent forwarding: AGENT_OUTDATED: stop and start the imp to update it\n',
    code: 0,
    signal: null,
  });
});

test('it gives a command no agent socket when the agent is outdated', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.listenError = buildRefused('AGENT_OUTDATED', 'stop and start the imp to update it');

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('git push', done);
  });

  await opened.result;

  const env = ctx.ssh.execs[0]?.env;

  invariant(env);

  expect(env.join('\n')).not.toInclude('SSH_AUTH_SOCK=');
});

test('it tries the agent socket again for the next session after any failure', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.listenError = buildRefused('AGENT_OUTDATED', 'stop and start the imp to update it');

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const first = await openSshChannel((done) => {
    client.exec('git push', done);
  });

  await first.result;

  ctx.ssh.stub.listenError = buildRefused('INTERNAL', 'unknown user "dev"');

  const second = await openSshChannel((done) => {
    client.exec('git push', done);
  });

  const result = await second.result;

  expect(result.stderr).toBe('imp: no agent forwarding: INTERNAL: unknown user "dev"\n');
});

test('it logs a key bound to a token in to its imps, as the token', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  await createToken(
    ctx.tokens,
    { name: 'boxes', scope: 'exec', imps: ['bo*'], sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  expect(ctx.ssh.execs[0]?.caller.principal).toMatchObject({ kind: 'ssh', display: 'boxes' });
});

test('it logs a key limited to a project in to an imp of that project named by its ID', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51',
    name: 'pr-52',
    project: 'forge',
  });

  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 4, signal: 0 });
  };

  const gateway = await startSshGateway(
    {
      ...ctx.deps,
      access: {
        ...ctx.deps.access,
        readKeyCaller: (blob) => {
          const found = ctx.deps.access.readKeyCaller(blob);

          invariant(found);

          const principal: Principal = {
            ...found.caller.principal,
            grants: [{ scope: 'exec', on: { projects: ['forge'] } }],
          };

          return { ...found, caller: { ...found.caller, principal } };
        },
      },
    },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const client = await openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result.code).toBe(4);
});

test('it refuses a key bound to dev-* on another imp before any imp lookup', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'dev', scope: 'exec', imps: ['dev-*'], sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.stub.lookups).toBe(0);
  expect(ctx.ssh.wakes).toStrictEqual([]);
});

test('it refuses a key bound to dev-* on an imp in a project, with one lookup and no wake', async () => {
  const ctx = await setupTest();

  ctx.ssh.putImp(buildMockCoreImp({ name: 'dev-a', project: 'web' }));

  const key = generateEd25519Key();

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'dev', scope: 'exec', imps: ['dev-*'], sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: 'dev-a',
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.stub.lookups).toBe(1);
  expect(ctx.ssh.wakes).toStrictEqual([]);
});

test('it refuses a key bound to dev-* on an imp that does not exist, with one lookup and no wake', async () => {
  const ctx = await setupTest();

  const key = generateEd25519Key();

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'dev', scope: 'exec', imps: ['dev-*'], sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: 'dev-a',
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.stub.lookups).toBe(1);
  expect(ctx.ssh.wakes).toStrictEqual([]);
});

test('it refuses a key on a read-only token as it refuses an unknown key', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'viewer', scope: 'read', imps: null, sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );

  expect(ctx.ssh.wakes).toStrictEqual([]);
  expect(ctx.ssh.tracker.count(imp.id)).toBe(0);
});

test('it logs a bound key that authorized_keys lists later in only as its token', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'dev', scope: 'exec', imps: ['dev-*'], sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const later = new Date(Date.now() + 60_000);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });
  utimesSync(ctx.keysPath, later, later);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it refuses a key once its binding is removed after its file line was', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'dev-box' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'dev', scope: 'exec', imps: ['dev-*'] },
    buildMockPrincipal(),
  );

  const removed = new Date(Date.now() + 60_000);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });
  utimesSync(ctx.keysPath, removed, removed);

  const answer = await ctx.tokens.addKey('dev', key.public);

  const added = requireAnswer(answer);

  const bound = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await ctx.tokens.removeKey('dev', added.fingerprint);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  expect(bound).toBeInstanceOf(Client);

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it refuses a key whose binding was removed', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(ctx.tokens, { name: 'ci', scope: 'exec', imps: null }, buildMockPrincipal());

  const answer = await ctx.tokens.addKey('ci', key.public);

  const added = requireAnswer(answer);

  const bound = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await ctx.tokens.removeKey('ci', added.fingerprint);

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  expect(bound).toBeInstanceOf(Client);

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it refuses a key from authorized_keys when the file is off', async () => {
  const ctx = await setupTest();
  const gateway = await startSshGateway(ctx.createDeps(null), 0, '127.0.0.1');

  onTestFinished(() => gateway.stop());

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const login = openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});

test('it logs a bound key in while authorized_keys is off', async () => {
  const ctx = await setupTest();
  const gateway = await startSshGateway(ctx.createDeps(null), 0, '127.0.0.1');

  onTestFinished(() => gateway.stop());

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'ci', scope: 'exec', imps: null, sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const login = openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const client = await login;

  expect(client).toBeInstanceOf(Client);
});

test('it audits a key from authorized_keys as key and its comment', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public} me@laptop\n`, { mode: 0o600 });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  await opened.result;

  expect(ctx.ssh.execs[0]?.caller.principal).toMatchObject({
    kind: 'ssh',
    display: 'key me@laptop',
  });
});

test('it ends a live ssh connection when its token is removed', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'ci', scope: 'exec', imps: null, sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  await ctx.tokens.remove('ci');

  await expect(closed.promise).resolves.toBeUndefined();
});

test('it ends a live ssh connection when its bound key is removed', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(ctx.tokens, { name: 'ci', scope: 'exec', imps: null }, buildMockPrincipal());

  const answer = await ctx.tokens.addKey('ci', key.public);

  const added = requireAnswer(answer);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  await ctx.tokens.removeKey('ci', added.fingerprint);

  await expect(closed.promise).resolves.toBeUndefined();
});

test('it ends at once a login whose key was removed as it logged in', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, '', { mode: 0o600 });

  await createToken(
    ctx.tokens,
    { name: 'ci', scope: 'exec', imps: null, sshKeys: [key.public] },
    buildMockPrincipal(),
  );

  const parsed = utils.parseKey(key.public);

  if (parsed instanceof Error) {
    throw parsed;
  }

  const keyId = ctx.tokens.findSshKey(parsed.getPublicSSH())?.keyId;

  invariant(keyId !== undefined);

  ctx.revocations.revoke(keyId);

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const closed = Promise.withResolvers<void>();

  client.once('close', closed.resolve);

  await expect(closed.promise).resolves.toBeUndefined();
});

test('it listens for ssh -R 0 on the guest loopback at the port the agent picks', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const [bound] = await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  expect(ctx.ssh.listeners[0]?.spec).toStrictEqual({ network: 'tcp', port: 0 });
  expect(bound).toBe(40_001);
});

test('it relays each guest client of ssh -R back to the client', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const reached: string[] = [];

  client.on('tcp connection', (info, accept) => {
    const channel = accept();

    reached.push(`${info.destIP}:${String(info.destPort)}`);

    channel.on('data', (data: Buffer) => {
      channel.write(`back:${data.toString()}`);
    });
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  ctx.ssh.listeners[0]?.connect(1);

  const accept = await waitFor(() => {
    const [first] = ctx.ssh.accepts;

    invariant(first);

    return first;
  });

  accept.send('hello');

  await waitFor(() => {
    expect(accept.input.join('')).toBe('back:hello');
  });

  // The client matches the channel to its forward by the address it asked for.
  expect(reached).toStrictEqual([':40001']);
});

test('it relays a guest client’s answer of ssh -R after the client half-closes', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const received: string[] = [];

  client.on('tcp connection', (_info, accept) => {
    const channel = accept();

    channel.on('data', (data: Buffer) => {
      received.push(data.toString());
    });

    channel.write('request');
    channel.end();
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  ctx.ssh.listeners[0]?.connect(1);

  const accept = await waitFor(() => {
    const [first] = ctx.ssh.accepts;

    invariant(first);

    expect(first.input).toContain('<eof>');

    return first;
  });

  accept.send('answer');
  accept.sendEof();

  await waitFor(() => {
    expect(received).not.toBeEmpty();
  });

  expect(received.join('')).toBe('answer');
  expect(accept.input).toStrictEqual(['request', '<eof>']);
});

test('it closes the guest listener of ssh -R when the client leaves', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  client.end();

  await waitFor(() => {
    expect(ctx.ssh.listeners[0]?.state.closed).toBeTrue();
  });
});

test('it listens for ssh -R to a unix socket at that path, and relays its clients', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const reached: string[] = [];

  client.on('unix connection', (info, accept) => {
    const channel = accept();

    reached.push(info.socketPath);

    channel.on('data', (data: Buffer) => {
      channel.write(`back:${data.toString()}`);
    });
  });

  await sendSshRequest((done) => {
    client.openssh_forwardInStreamLocal('/home/dev/.atc/atc.sock', done);
  });

  ctx.ssh.listeners[0]?.connect(1);

  const accept = await waitFor(() => {
    const [first] = ctx.ssh.accepts;

    invariant(first);

    return first;
  });

  accept.send('report');

  await waitFor(() => {
    expect(accept.input.join('')).toBe('back:report');
  });

  expect(ctx.ssh.listeners[0]?.spec).toStrictEqual({
    network: 'unix',
    path: '/home/dev/.atc/atc.sock',
  });

  expect(reached).toStrictEqual(['/home/dev/.atc/atc.sock']);
});

test('it refuses ssh -R on a bind address other than the loopback', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = sendSshRequest<[number]>((done) => {
    client.forwardIn('10.0.0.5', 8000, done);
  });

  await expect(forward).rejects.toThrowWithMessage(Error, 'Unable to bind to 10.0.0.5:8000');

  expect(ctx.ssh.listeners).toStrictEqual([]);
});

test('it refuses ssh -R at once when the guest cannot listen on the port', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  ctx.ssh.stub.listenError = buildRefused(
    'LISTEN_FAILED',
    'port 80 needs root in the imp; pick a port above 1023',
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = sendSshRequest<[number]>((done) => {
    client.forwardIn('', 80, done);
  });

  await expect(forward).rejects.toThrowWithMessage(Error, 'Unable to bind to :80');
});

test.each([
  ['the agent sockets', '/run/imp/ssh-agent/x/agent.sock'],
  ['a relative path', 'app.sock'],
])('it refuses ssh -R to a unix socket at %s', async (_label, socketPath) => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const forward = sendSshRequest((done) => {
    client.openssh_forwardInStreamLocal(socketPath, done);
  });

  await expect(forward).rejects.toThrowWithMessage(Error, `Unable to bind to ${socketPath}`);

  expect(ctx.ssh.listeners).toStrictEqual([]);
});

test.each(['0.0.0.0', '*', 'localhost', '::'])(
  'it binds ssh -R on %s to the guest loopback',
  async (bindAddr) => {
    const ctx = await setupTest();

    const imp = buildMockCoreImp({ project: null });
    const key = generateEd25519Key();

    ctx.ssh.putImp(imp);

    writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

    const client = await openSshClient({
      host: '127.0.0.1',
      port: ctx.gateway.port,
      username: imp.name,
      privateKey: key.private,
    });

    await sendSshRequest<[number]>((done) => {
      client.forwardIn(bindAddr, 9000, done);
    });

    expect(ctx.ssh.listeners.map((listener) => listener.spec)).toStrictEqual([
      { network: 'tcp', port: 9000 },
    ]);
  },
);

test('it listens once for two requests for the same remote forward at once', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const settled = await Promise.allSettled(
    [1, 2].map(() =>
      sendSshRequest<[number]>((done) => {
        client.forwardIn('localhost', 9000, done);
      }),
    ),
  );

  expect(settled.map((result) => result.status)).toIncludeSameMembers(['fulfilled', 'rejected']);
  expect(ctx.ssh.listeners).toHaveLength(1);
});

test('it closes the guest listener of a cancelled remote forward', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('localhost', 9000, done);
  });

  await sendSshRequest((done) => {
    client.unforwardIn('localhost', 9000, done);
  });

  await waitFor(() => {
    expect(ctx.ssh.listeners[0]?.state.closed).toBeTrue();
  });
});

test('it closes a guest client of ssh -R at once when the ssh client refuses it', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  client.on('tcp connection', (_info, _accept, reject) => {
    reject();
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 9000, done);
  });

  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts[0]?.state.closed).toBeTrue();
  });
});

test('it runs no command on an open connection once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51',
    name: 'dev',
    project: 'orchard',
  });

  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: NOT_FOUND: imp orchard/dev not found\n',
  });

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it runs no command on an open connection once the imp lost the token’s label', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51',
    project: null,
    name: 'dev',
    labels: { team: 'fruit' },
  });

  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { labels: { team: 'fruit' } } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, labels: {} });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: NOT_FOUND: imp dev not found\n',
  });

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it refuses a new command on the open connection alike when the imp is hidden or gone', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51',
    name: 'dev',
    project: 'orchard',
  });

  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({
    ...imp,
    claim: {
      ownerMay: 'keep',
      isHidden: true,
      refusal: { kind: 'refused', code: 'MOVING', message: 'Held by another operation.' },
    },
  });

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const hidden = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const hiddenResult = await hidden.result;

  ctx.ssh.removeImp(imp.id);

  const absent = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const absentResult = await absent.result;

  expect(hiddenResult).toStrictEqual(absentResult);

  expect(absentResult).toStrictEqual({
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: NOT_FOUND: imp orchard/dev not found\n',
  });

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it runs a command on an open connection after a change that keeps the imp in the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, name: 'renamed', labels: { team: 'fruit' } });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result.code).toBe(0);
});

test('it starts no sftp on an open connection once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({
    id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51',
    name: 'dev',
    project: 'orchard',
  });

  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });

  const opened = await openSshChannel((done) => {
    client.subsys('sftp', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: NOT_FOUND: imp orchard/dev not found\n',
  });

  expect(ctx.ssh.execs).toStrictEqual([]);
});

test('it dials no forward on an open connection once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });

  const opening = openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 8080, done);
  });

  await expect(opening).rejects.toThrow();

  expect(ctx.ssh.dials).toStrictEqual([]);
});

test('it dials no streamlocal forward on an open connection once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });

  const opening = openSshChannel((done) => {
    client.openssh_forwardOutStreamLocal('/home/dev/app.sock', done);
  });

  await expect(opening).rejects.toThrow();

  expect(ctx.ssh.dials).toStrictEqual([]);
});

test('it opens no guest listener for ssh -R once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });

  const listening = sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  await expect(listening).rejects.toThrow();

  expect(ctx.ssh.listeners).toStrictEqual([]);
});

test('it closes a guest client of an open ssh -R once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  const reached: string[] = [];

  client.on('tcp connection', (info, accept) => {
    accept();

    reached.push(info.destIP);
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });
  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts[0]?.state.closed).toBeTrue();
  });

  expect(reached).toStrictEqual([]);
});

test('it closes a guest client whose ssh -R channel opened as the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  client.on('tcp connection', (_info, accept) => {
    ctx.ssh.putImp({ ...imp, project: 'vault' });

    accept();
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts[0]?.state.closed).toBeTrue();
  });
});

test('it closes a guest client of the agent socket once the imp left the token’s project', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  const agent = await startStubSshAgent({ mode: 'answer' });

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
    agent: agent.path,
    agentForward: true,
  });

  const opened = await openSshChannel((done) => {
    client.exec('ssh-add -l', done);
  });

  await opened.result;

  ctx.ssh.putImp({ ...imp, project: 'vault' });
  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts[0]?.state.closed).toBeTrue();
  });

  expect(ctx.logs.join('\n')).toInclude('NOT_FOUND: imp');
});

test('it closes a refused guest client as impd, so an expired login still closes it', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  await sendSshRequest<[number]>((done) => {
    client.forwardIn('', 0, done);
  });

  ctx.ssh.putImp({ ...imp, project: 'vault' });
  ctx.ssh.listeners[0]?.connect(1);

  await waitFor(() => {
    expect(ctx.ssh.accepts).toHaveLength(1);
  });

  expect(ctx.ssh.accepts[0]?.by).toBe('impd');
});

test('it runs a command after the imp left the token’s project during the login and came back', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ id: '01a2cd70-60a3-7130-8e5f-4b943adfbf51', project: 'orchard' });
  const key = generateEd25519Key();

  ctx.ssh.putImp(imp);

  await createToken(
    ctx.tokens,
    {
      name: 'ci',
      grants: [{ scope: 'exec', on: { projects: ['orchard'] } }],
      sshKeys: [key.public],
    },
    buildMockPrincipal(),
  );

  ctx.ssh.stub.onExec = (run) => {
    run.emit({ type: 'exit', code: 0, signal: 0 });
  };

  const gateway = await startSshGateway(
    {
      ...ctx.deps,

      // the imp moves as soon as the login has read it
      readImp: mock(ctx.deps.readImp).mockImplementationOnce(async (ref) => {
        const found = await ctx.deps.readImp(ref);

        ctx.ssh.putImp({ ...imp, project: 'vault' });

        return found;
      }),
    },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const client = await openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.id,
    privateKey: key.private,
  });

  await waitFor(() => {
    expect(ctx.logs.join('\n')).toInclude('could not wake: NOT_FOUND');
  });

  ctx.ssh.putImp(imp);

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result.code).toBe(0);
});

test('it answers NOT_FOUND to a command that waits on a refused wake of an imp that is gone', async () => {
  const ctx = await setupTest();

  const imp = buildMockCoreImp({ project: null, name: 'box' });
  const key = generateEd25519Key();
  const wake = Promise.withResolvers<Refused>();

  ctx.ssh.putImp(imp);

  writeFileSync(ctx.keysPath, `${key.public}\n`, { mode: 0o600 });

  const gateway = await startSshGateway(
    { ...ctx.deps, openGuest: () => wake.promise },
    0,
    '127.0.0.1',
  );

  onTestFinished(() => gateway.stop());

  const client = await openSshClient({
    host: '127.0.0.1',
    port: gateway.port,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  ctx.ssh.removeImp(imp.id);
  wake.resolve(buildRefused('MOVING', 'Held by another operation.'));

  const result = await opened.result;

  expect([result.code, result.stderr]).toStrictEqual([255, 'imp: NOT_FOUND: imp box not found\n']);
});
