import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, runImp } from '@impz/e2e-harness/run-imp';
import { SSH_HOST_OTHER_KEY, runSsh, setupSshClient } from '@impz/e2e-harness/run-ssh';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// One stack for every release, so ssh stops before the imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const ssh = await setupSshClient();

  stack.defer(() => ssh.cleanup());

  return { prefix: getSuitePrefix('ssh'), stack, client, ssh };
}

test('it wakes a sleeping imp on ssh but not on a refused login', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}wake`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await runImp('sleep', name, '--human');

  const unknownUser = await runSsh(ctx.ssh, 'nobody', ['true']);
  const unknownKey = await runSsh(ctx.ssh, name, ['true'], { host: SSH_HOST_OTHER_KEY });
  const afterRefusals = await readState(name);

  expect(unknownUser).toStrictEqual({
    exitCode: 255,
    stdout: '',
    stderr: expect.toInclude('Permission denied (publickey)'),
  });

  expect(unknownKey).toStrictEqual({
    exitCode: 255,
    stdout: '',
    stderr: expect.toInclude('Permission denied (publickey)'),
  });

  expect(afterRefusals).toBe('sleeping');

  const started = Date.now();

  const woken = await runSsh(ctx.ssh, name, ['echo awake']);

  writeMetric('sshWakeExecMs', Date.now() - started);

  const afterLogin = await readState(name);

  expect(woken.stdout).toBe('awake\n');
  expect(afterLogin).toBe('running');
});
