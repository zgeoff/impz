import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import {
  GUEST_SERVERS,
  PAGE,
  openHeldSocket,
  readPage,
  sendRequest,
  startProxy,
} from '@impz/e2e-harness/start-proxy';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import invariant from 'tiny-invariant';

// One stack for every release, so the proxy stops before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('proxy-wake'), stack, client };
}

test('it wakes an imp on a proxied connection, and drops connections on a forced sleep', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}a`;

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
  await runShellInImp(name, GUEST_SERVERS);

  const proxy = await startProxy(name, '0:8080', '0:9002');

  ctx.stack.defer(async () => {
    await proxy.stop();
  });

  const [pagePort, countPort] = proxy.ports;

  invariant(pagePort !== undefined);
  invariant(countPort !== undefined);

  await runImp('sleep', name);

  const started = Date.now();

  const page = await readPage(`http://127.0.0.1:${String(pagePort)}/`);

  writeMetric('proxyWakeMs', Date.now() - started);

  const afterPage = await readState(name);

  expect(page).toBe(PAGE);
  expect(afterPage).toBe('running');

  const dropped = await openHeldSocket(countPort);

  ctx.stack.defer(() => {
    dropped.socket.destroy();
  });

  await runImp('sleep', name, '--human');
  await dropped.closed;

  await waitFor('the lost notice', () => {
    if (!proxy.readStderr().includes(`${name}:9002: the connection in the imp was lost`)) {
      throw new Error(`impz proxy said ${proxy.readStderr()}`);
    }
  });

  const reply = await sendRequest(countPort, 'again');
  const afterReply = await readState(name);
  const code = await proxy.stop();

  expect(reply).toBe('got 5 bytes\n');
  expect(afterReply).toBe('running');
  expect(code).toBe(0);
});
