import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { HOST_B, readMoveHosts } from '@impz/e2e-harness/move-hosts';
import { registerMoveRemoval } from '@impz/e2e-harness/register-move-removal';
import { createInstanceClient, requireImp, runImp, runImpWith } from '@impz/e2e-harness/run-imp';
import { listLeasesOn, sendHostRpc } from '@impz/e2e-harness/send-host-rpc';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = readMoveHosts({ tailnet: 'off' });

  const client = await createInstanceClient();
  const clientB = await createInstanceClient(hosts.hostB);

  return { prefix: getSuitePrefix('moves'), stack, hosts, client, clientB };
}

test('it ends the leases and the hold of a stop move, and brings none of them to the target', async () => {
  const ctx = await setupTest();

  const leased = `${ctx.prefix}leased`;

  await runImp(
    'create',
    leased,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, leased);

  await waitForExec(leased);

  const acquired = await sendHostRpc(ctx.hosts.hostA, 'leases/acquire', {
    name: leased,
    label: 'job',
    ttlSeconds: 600,
  });

  await runImp('hold', leased, '30m', '--human');

  const out = await runImpWith(
    { env: ctx.hosts.cliEnv },
    'move',
    leased,
    HOST_B,
    '--stop',
    '--human',
  );

  const leases = await listLeasesOn(ctx.hosts.hostB, leased);
  const row = await requireImp(leased, ctx.hosts.hostB);

  expect(acquired.ok).toBeTrue();
  expect(out).toContain(`${leased}: moved to ${HOST_B}`);
  expect(row.state).toBe('stopped');
  expect(leases).toStrictEqual([]);
});
