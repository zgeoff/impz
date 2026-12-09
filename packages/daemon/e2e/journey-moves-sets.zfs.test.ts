import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { HOST_B, readMoveHosts } from '@impz/e2e-harness/move-hosts';
import { registerMoveRemoval } from '@impz/e2e-harness/register-move-removal';
import {
  createInstanceClient,
  readImp,
  requireImp,
  runImp,
  runImpWith,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec, writeGuestFile } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = readMoveHosts({ tailnet: 'off', env: { IMP_MOVE_SETS: 'true' } });

  const client = await createInstanceClient();
  const clientB = await createInstanceClient(hosts.hostB);

  return { prefix: getSuitePrefix('moves-sets'), stack, hosts, client, clientB };
}

test('it moves a running imp over a set with one call, and boots it on the target with its disk', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}run`;

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'), '--memory', '256');

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, name);

  await waitForExec(name);
  await writeGuestFile(name, '/root/moved', 'set-ok');

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', name, HOST_B);
  const left = await readImp(name);

  expect(out).toContain(`${name}: moved to ${HOST_B}`);
  expect(left).toBeUndefined();

  const row = await requireImp(name, ctx.hosts.hostB);

  expect(row.state).toBe('stopped');

  await runImpWith({ target: ctx.hosts.hostB }, 'start', name);

  const content = await waitFor(`${name} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', name, '--', 'cat', '/root/moved'),
  );

  expect(content).toBe('set-ok\n');
});
