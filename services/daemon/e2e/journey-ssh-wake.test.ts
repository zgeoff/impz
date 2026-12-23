import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, runImp } from '@impz/e2e-harness/run-imp';
import { runSsh, setupSshClient } from '@impz/e2e-harness/run-ssh';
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

  return { prefix: getSuitePrefix('ssh-wake'), stack, client, ssh };
}

test('it wakes a sleeping imp on ssh and runs the command', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}a`;

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await runImp('sleep', name);

  const started = Date.now();

  const woken = await runSsh(ctx.ssh, name, ['echo awake']);

  writeMetric('sshWakeExecMs', Date.now() - started);

  const afterLogin = await readState(name);

  expect(woken.stdout).toBe('awake\n');
  expect(afterLogin).toBe('running');
});
