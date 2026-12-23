import { expect, onTestFinished, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { claimFreePorts } from '@zgeoff/testing/process';
import { generateEd25519Key } from '../../surface/ssh/load-or-create-host-key';
import { openSshChannel } from '../../test-utils/surface/open-ssh-channel';
import { openSshClient } from '../../test-utils/surface/open-ssh-client';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ports = claimFreePorts(1, { cleanup: 'manual' });

  stack.defer(ports.release);

  const harness = await startTestImpd(stack, {
    env: { IMP_SSH_PORT: String(ports.take()) },

    // the program prints the two variables that a grant sets
    guest: {
      exec: (run) => {
        run.stdout.write(`${run.env['HTTPS_PROXY'] ?? ''} ${run.env['GH_TOKEN'] ?? ''}`);

        return { code: 0 };
      },
    },
  });

  const key = generateEd25519Key();

  await writeFile(join(harness.dataDir, 'ssh', 'authorized_keys'), `${key.public}\n`, {
    mode: 0o600,
  });

  await harness.createTestImage('ubuntu');

  return { harness, key };
}

test('it gives a program over ssh the broker variables of the imp’s grant', async () => {
  const ctx = await setupTest();

  await ctx.harness.impd.imps.createImp({ name: 'dev' });
  await ctx.harness.impd.broker.addSecret({ name: 'gh', kind: 'github', value: 'ghp_SECRET' });
  await ctx.harness.impd.broker.addGrant({ kind: 'name', name: 'dev' }, 'gh');

  const client = await openSshClient({
    host: '127.0.0.1',
    port: ctx.harness.config.sshPort ?? 0,
    username: 'dev',
    privateKey: ctx.key.private,
  });

  const opened = await openSshChannel((done) => {
    client.exec('env', done);
  });

  const result = await opened.result;

  expect(result).toMatchObject({
    code: 0,
    stdout: expect.stringMatching(/^http:\/\/[\d.]+:\d+ imp-broker-placeholder$/v),
  });
});
