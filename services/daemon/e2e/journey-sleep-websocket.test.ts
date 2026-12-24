import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { openProxySocket, sendAndRead } from '@impz/e2e-harness/open-proxy-socket';
import { readThroughProxy } from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, runImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// One stack for every release, so each socket closes before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('sleep'), stack, client };
}

test('it wakes a sleeping imp on a WebSocket upgrade, and relays the server’s greeting and an echo', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}upgrade`;

  await runImp('create', name, '--image', resolveImageName('e2e-ws'), '--memory', '512', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const page = await waitFor(`${name} to serve HTTP`, () => readThroughProxy(name));

  await runImp('sleep', name, '--human');

  const upgrading = Date.now();

  const woken = await openProxySocket(name);

  ctx.stack.defer(() => {
    woken.socket.close();
  });

  const greeting = await woken.readMessage();

  writeMetric('wakeOnWebSocketMs', Date.now() - upgrading);

  const text = await sendAndRead(woken, 'woken');
  const state = await readState(name);

  woken.socket.close();

  await woken.closed;

  expect(page).toBe('e2e-ws-ok');
  expect(greeting).toBe('hello');
  expect(text).toBe('echo woken');
  expect(state).toBe('running');
});
