import { expect, onTestFinished, test } from 'bun:test';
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

  await runImp('new', name, '--image', resolveImageName('e2e-tiny'));

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const readLink = async () => ({
    address: await runShellInImp(name, 'ip -4 -o addr show eth0 | tr -s " " | cut -d " " -f 4'),
    route: await runShellInImp(name, 'ip -4 route show default'),
  });

  const first = await readLink();
  const row = await requireImp(name);

  await runImp('sleep', name);
  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'));

  const woken = await readLink();

  // busybox nc stops at the end of its stdin, so the sleep holds it open for the answer
  const status = await runShellInImp(
    name,
    String.raw`(printf 'CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n'; sleep 3) | nc -w 5 10.0.0.1 7081 | head -n 1 | cut -d ' ' -f 2`,
  );

  expect(first.address).toBe('10.0.0.2/30');
  expect(first.route).toContain('default via 10.0.0.1');
  expect(row.ip).not.toBe('10.0.0.2');
  expect(woken).toStrictEqual(first);
  expect(status).toMatch(/^\d{3}$/v);
});
