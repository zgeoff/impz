import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import { AgentProtocol, utils } from 'ssh2';
import type { ParsedKey } from 'ssh2';
import invariant from 'tiny-invariant';
import { generateEd25519Key } from '../../platform/ssh/generate-ed25519-key';
import { openSshChannel } from '../../test-utils/features/open-ssh-channel';
import { openSshClient } from '../../test-utils/features/open-ssh-client';
import { startStubKeyAgent } from '../../test-utils/vm/start-stub-key-agent';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ports = claimFreePorts(1, { cleanup: 'manual' });

  stack.defer(ports.release);

  const harness = await startTestImpd(stack, {
    env: { IMP_SSH_PORT: String(ports.take()) },

    // the program prints where its agent socket is
    guest: {
      exec: (run) => {
        run.stdout.write(run.env['SSH_AUTH_SOCK'] ?? '');

        return { code: 0 };
      },
    },
  });

  const key = generateEd25519Key();

  await writeFile(join(harness.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, {
    mode: 0o600,
  });

  await harness.createTestImage('ubuntu');
  await harness.impd.imps.createImp({ name: 'dev' });

  const guest = await harness.startGuest('dev');

  // logs in with agent forwarding, and gives the path of the socket in the imp
  const openForwarding = async (agent: string) => {
    const client = await openSshClient({
      host: '127.0.0.1',
      port: harness.config.sshPort ?? 0,
      username: 'dev',
      privateKey: key.private,
      agent,
      agentForward: true,
    });

    const opened = await openSshChannel((done) => {
      client.exec('echo "$SSH_AUTH_SOCK"', done);
    });

    const result = await opened.result;

    return { client, socket: result.stdout };
  };

  return { guest, openForwarding, client: harness.client };
}

test('it carries a list and a signature between a program in the imp and the client’s agent', async () => {
  const ctx = await setupTest();

  const key = utils.parseKey(generateEd25519Key().private);

  invariant(!(key instanceof Error));

  const agent = await startStubKeyAgent(key);
  const forwarding = await ctx.openForwarding(agent.path);
  const stream = await ctx.guest.connect(forwarding.socket);

  const protocol = new AgentProtocol(true);

  stream.pipe(protocol).pipe(stream);

  const listed = Promise.withResolvers<ParsedKey[]>();

  protocol.getIdentities((_failure, keys) => {
    listed.resolve(keys ?? []);
  });

  const keys = await listed.promise;

  const data = Buffer.from('a commit to sign');
  const signed = Promise.withResolvers<Buffer>();

  protocol.sign(key, data, (_failure, signature) => {
    signed.resolve(signature ?? Buffer.alloc(0));
  });

  const signature = await signed.promise;

  expect(keys.map((each) => each.getPublicSSH())).toStrictEqual([key.getPublicSSH()]);
  expect(key.verify(data, signature)).toBeTrue();
});

// the limit is the promise: a program such as ssh-add must not hang on an agent that is gone
test('it ends a program’s connection within 3 s, with no answer, when the client’s agent is gone', async () => {
  const ctx = await setupTest();
  const directory = await mkdtemp(join(tmpdir(), 'imp-agent-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const forwarding = await ctx.openForwarding(join(directory, 'gone.sock'));
  const stream = await ctx.guest.connect(forwarding.socket);
  const answer = await buffer(stream);

  expect(answer).toHaveLength(0);
}, 3000);

test('it removes the socket when the ssh connection ends', async () => {
  const ctx = await setupTest();

  const key = utils.parseKey(generateEd25519Key().private);

  invariant(!(key instanceof Error));

  const agent = await startStubKeyAgent(key);
  const forwarding = await ctx.openForwarding(agent.path);

  forwarding.client.end();

  await waitFor(async () => {
    await expect(ctx.guest.connect(forwarding.socket)).rejects.toThrow(
      'no reverse forward listens',
    );
  });
});

test('it replaces the forwarded agent socket on the same ssh connection after sleep', async () => {
  const ctx = await setupTest();

  const key = utils.parseKey(generateEd25519Key().private);

  invariant(!(key instanceof Error));

  const agent = await startStubKeyAgent(key);
  const before = await ctx.openForwarding(agent.path);

  await ctx.client.imps.sleep({ name: 'dev' });

  const opened = await openSshChannel((done) => {
    before.client.exec('echo "$SSH_AUTH_SOCK"', done);
  });

  const after = await opened.result;

  await expect(ctx.guest.connect(before.socket)).rejects.toThrow('no reverse forward listens');

  const stream = await ctx.guest.connect(after.stdout);

  const protocol = new AgentProtocol(true);

  stream.pipe(protocol).pipe(stream);

  const listed = Promise.withResolvers<ParsedKey[]>();

  protocol.getIdentities((_failure, keys) => {
    listed.resolve(keys ?? []);
  });

  const keys = await listed.promise;

  expect(after.stdout).not.toBe(before.socket);
  expect(keys.map((each) => each.getPublicSSH())).toStrictEqual([key.getPublicSSH()]);
});
