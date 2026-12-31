import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { buildRefused, isRefused } from '../../core/tables/refused';
import { readImpByName } from '../../platform/db/list-imps';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { listApiCalls } from '../../services/access/storage/list-api-calls';
import { openSshChannel } from '../../test-utils/surface/open-ssh-channel';
import { openSshClient } from '../../test-utils/surface/open-ssh-client';

interface SetupOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly frozenClockMs?: number;
  readonly dataDir?: string;
}

function setupTest(options: SetupOptions) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack, options);
}

test('it times the audit entry of an SSH login on the clock it was given', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const ctx = await setupTest({
    env: { IMP_SSH_PORT: String(ports.take()) },

    // a frozen time past the wall time, since an entry never lasts less than 0 ms
    frozenClockMs: Date.UTC(2100, 0, 1),
  });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const key = generateEd25519Key();

  await writeFile(join(ctx.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.config.sshPort ?? 0,
    username: 'dev',
    privateKey: key.private,
  });

  await openSshChannel((done) => {
    client.exec('true', done);
  });

  const login = await waitFor(async () => {
    const calls = await listApiCalls(ctx.db, null, 10, null);

    return calls.find((call) => call.procedure === 'ssh') ?? null;
  });

  invariant(login);

  expect(login.durationMs).toBe(0);
});

test('it keeps an imp awake under a quiet SSH connection', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const ctx = await setupTest({
    env: { IMP_SSH_PORT: String(ports.take()), IMP_IDLE_TIMEOUT_S: '60' },
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const key = generateEd25519Key();

  await writeFile(join(ctx.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.config.sshPort ?? 0,
    username: 'dev',
    privateKey: key.private,
  });

  onTestFinished(() => {
    client.end();
  });

  ctx.advance(120_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('running');
});

test('it accepts a login to a visible claimed imp and prints the owner’s refusal on the channel', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const ctx = await setupTest({
    env: { IMP_SSH_PORT: String(ports.take()) },
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const claimed = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token: owner.buildToken('work-item'),
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'Held by another operation.'),
      }),
    );

    invariant(!isRefused(claimed));
  });

  const key = generateEd25519Key();

  await writeFile(join(ctx.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.config.sshPort ?? 0,
    username: imp.name,
    privateKey: key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('true', done);
  });

  const result = await opened.result;

  expect(result).toStrictEqual({
    code: 255,
    signal: null,
    stdout: '',
    stderr: 'imp: MOVING: Held by another operation.\n',
  });

  expect(ctx.imps.tracker.count(imp.id, 'ssh')).toBe(0);
});

test('it sleeps an idle imp once its SSH client has left', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const ctx = await setupTest({
    env: { IMP_SSH_PORT: String(ports.take()), IMP_IDLE_TIMEOUT_S: '60' },
    frozenClockMs: Date.UTC(2026, 0, 1),
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  const key = generateEd25519Key();

  await writeFile(join(ctx.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.config.sshPort ?? 0,
    username: 'dev',
    privateKey: key.private,
  });

  client.end();

  await waitFor(() => {
    expect(ctx.imps.tracker.count(imp.id, 'ssh')).toBe(0);
  });

  ctx.advance(120_000);

  await ctx.impd.idle.runCheck();

  const checked = await readImpByName(ctx.db, 'dev');

  expect(checked?.state).toBe('sleeping');
});

test('it starts no gateway when IMP_SSH_PORT turns it off', async () => {
  const ctx = await setupTest({ env: { IMP_SSH_PORT: '0' } });

  const ssh = ctx.impd.parts.find((part) => part.name === 'ssh');

  invariant(ssh?.open);

  const close = await ssh.open();

  const hasHostKey = existsSync(join(ctx.dataDir, 'ssh', 'host_key'));

  expect([close, hasHostKey]).toStrictEqual([undefined, false]);
});

test.each([
  ['corrupt', (path: string) => writeFile(path, 'garbage')],
  ['unreadable', (path: string) => mkdir(path)],
])('it warns of a host key that is %s and leaves the gateway off', async (_label, seedHostKey) => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const port = String(ports.take());

  const dataDir = await mkdtemp(join(tmpdir(), 'imp-ssh-key-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  await mkdir(join(dataDir, 'ssh'), { mode: 0o700 });
  await seedHostKey(join(dataDir, 'ssh', 'host_key'));

  const ctx = await setupTest({ dataDir, env: { IMP_SSH_PORT: port } });
  const response = await fetch(new URL('/health', ctx.url));
  const health: unknown = await response.json();

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [expect.stringMatching(new RegExp(`^SSH_OFF: not started on :${port}: \\S`, 'v'))],
  });
});

test('it refuses a key from authorized_keys when IMP_SSH_AUTHORIZED_KEYS is false', async () => {
  const ports = claimFreePorts(1, { cleanup: 'manual' });

  onTestFinished(ports.release);

  const ctx = await setupTest({
    env: { IMP_SSH_PORT: String(ports.take()), IMP_SSH_AUTHORIZED_KEYS: 'false' },
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const key = generateEd25519Key();

  await writeFile(join(ctx.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, { mode: 0o600 });

  const login = openSshClient({
    host: '127.0.0.1',
    port: ctx.config.sshPort ?? 0,
    username: 'dev',
    privateKey: key.private,
  });

  await expect(login).rejects.toThrowWithMessage(
    Error,
    'All configured authentication methods failed',
  );
});
