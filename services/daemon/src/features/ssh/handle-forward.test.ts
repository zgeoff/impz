import { expect, mock, onTestFinished, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import type { TestDialHandler, TestExecHandler } from '@impz/testing';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { openSshChannel } from '../../test-utils/features/open-ssh-channel';
import { openSshClient } from '../../test-utils/features/open-ssh-client';
import { buildStubReplyServer } from '../../test-utils/vm/build-stub-reply-server';
import { resolveSocketTarget, resolveTcpTarget } from './handle-forward';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ports = claimFreePorts(1, { cleanup: 'manual' });

  stack.defer(ports.release);

  const guest: { exec: TestExecHandler; dial: TestDialHandler } = {
    exec: () => ({ code: 0 }),
    dial: () => buildStubReplyServer((asked) => `got ${asked}`),
  };

  const harness = await startTestImpd(stack, {
    env: { IMP_SSH_PORT: String(ports.take()) },
    guest: { exec: (run) => guest.exec(run), dial: (dial) => guest.dial(dial) },
  });

  const key = generateEd25519Key();

  await writeFile(join(harness.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, {
    mode: 0o600,
  });

  await harness.createTestImage('ubuntu');

  const openClient = (username: string) =>
    openSshClient({
      host: '127.0.0.1',
      port: harness.config.sshPort ?? 0,
      username,
      privateKey: key.private,
    });

  return { guest, imps: harness.impd.imps, openClient };
}

test.each([
  ['localhost', '127.0.0.1:8080'],
  ['LOCALHOST', '127.0.0.1:8080'],
  ['127.0.0.1', '127.0.0.1:8080'],
  ['::1', '[::1]:8080'],
])('it dials a TCP forward to %s at %s in the guest', (host, address) => {
  expect(resolveTcpTarget(host, 8080)).toStrictEqual({ network: 'tcp', address });
});

test.each(['10.66.0.1', 'example.com', '0.0.0.0', '10.66.0.6'])(
  'it refuses a TCP forward to %s, which is not the guest’s loopback',
  (host) => {
    expect(resolveTcpTarget(host, 22)).toBeNull();
  },
);

test.each([0, 65_536, 1.5])('it refuses a TCP forward to port %d', (port) => {
  expect(resolveTcpTarget('localhost', port)).toBeNull();
});

test('it dials a streamlocal forward at its absolute path', () => {
  expect(resolveSocketTarget('/run/app.sock', '/run/imp/')).toStrictEqual({
    network: 'unix',
    address: '/run/app.sock',
  });
});

test('it dials a relative streamlocal path from the root', () => {
  expect(resolveSocketTarget('tmp/app.sock', '/run/imp/')).toStrictEqual({
    network: 'unix',
    address: '/tmp/app.sock',
  });
});

test.each([
  '/run/imp/ssh-agent/ab/agent.sock',
  '/run/./imp/ssh-agent/ab/agent.sock',
  '/tmp/../run/imp/x.sock',
  '//run/imp/x.sock',
  'run/imp/x.sock',
])('it refuses a streamlocal forward to %s, under impd’s /run/imp', (path) => {
  expect(resolveSocketTarget(path, '/run/imp/')).toBeNull();
});

test('it carries a forward to a server in the imp, and the reply back after a half-close', async () => {
  const ctx = await setupTest();

  const dialed = mock<TestDialHandler>(() => buildStubReplyServer((asked) => `got ${asked}`));

  ctx.guest.dial = dialed;

  await ctx.imps.createImp({ name: 'dev' });

  const client = await ctx.openClient('dev');

  const opened = await openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 8080, done);
  });

  opened.channel.end('request');

  const result = await opened.result;

  expect(result.stdout).toBe('got request');
  expect(dialed).toHaveBeenCalledExactlyOnceWith({ imp: 'dev', port: 8080, path: null });
});

test('it carries a forward while a program runs on the same connection', async () => {
  const ctx = await setupTest();

  ctx.guest.exec = async (run) => {
    const typed = await text(run.stdin);

    run.stdout.write(`read ${typed}`);

    return { code: 0 };
  };

  await ctx.imps.createImp({ name: 'dev' });

  const client = await ctx.openClient('dev');

  const program = await openSshChannel((done) => {
    client.exec('sh', done);
  });

  const forward = await openSshChannel((done) => {
    client.forwardOut('127.0.0.1', 50_000, 'localhost', 8080, done);
  });

  forward.channel.end('request');

  const forwarded = await forward.result;

  program.channel.end('exit');

  const ran = await program.result;

  expect(forwarded.stdout).toBe('got request');
  expect(ran).toMatchObject({ stdout: 'read exit', code: 0 });
});
