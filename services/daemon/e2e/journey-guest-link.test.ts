import { expect, onTestFinished, test } from 'bun:test';
import { buildConnectProbe } from '@impz/e2e-harness/build-connect-probe';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  requireImp,
  runImp,
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('guest-link'), stack, client };
}

test('it gives a new imp the fixed inside link, keeps it across a sleep and a wake, and still reaches the broker', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}a`;

  await runImp('create', name, '--image', resolveImageName('e2e-tiny'), '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const readLink = async () => ({
    address: await runShellInImp(name, 'ip -4 -o addr show eth0 | tr -s " " | cut -d " " -f 4'),
    route: await runShellInImp(name, 'ip -4 route show default'),
  });

  const first = await readLink();
  const row = await requireImp(name);

  await runImp('sleep', name, '--human');
  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'));

  const woken = await readLink();

  const status = await runShellInImp(
    name,
    buildConnectProbe({ proxyHost: '10.0.0.1', target: 'example.org:443' }),
  );

  expect(first.address).toBe('10.0.0.2/30');
  expect(first.route).toContain('default via 10.0.0.1');
  expect(row.ip).not.toBe('10.0.0.2');
  expect(woken).toStrictEqual(first);
  expect(status).toMatch(/^\d{3}$/v);
});
