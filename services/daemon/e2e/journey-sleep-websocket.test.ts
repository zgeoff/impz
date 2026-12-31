import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { openProxySocket, sendAndRead } from '@impz/e2e-harness/open-proxy-socket';
import { readThroughProxy } from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, runImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitAwakePastIdle } from '@impz/e2e-harness/wait-awake-past-idle';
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

test('it leaves no WebSocket hanging after a requested sleep and a wake', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}asked-sleep`;

  await runImp('create', name, '--image', resolveImageName('e2e-ws'), '--memory', '512', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await waitFor(`${name} to serve HTTP`, () => readThroughProxy(name));

  const connection = await openProxySocket(name);

  ctx.stack.defer(() => {
    connection.socket.close();
  });

  await connection.readMessage();

  await runImp('sleep', name, '--human');

  const slept = await readState(name);
  const page = await readThroughProxy(name);

  const outcome = await Promise.race([
    connection.closed.then(() => 'closed'),
    sendAndRead(connection, 'still here'),
  ]);

  expect({ slept, page }).toStrictEqual({ slept: 'sleeping', page: 'e2e-ws-ok' });
  expect(outcome).toBeOneOf(['echo still here', 'closed']);
});

test('it keeps an imp awake for a quiet WebSocket, and sleeps it after the socket closes', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}quiet-socket`;

  await runImp('create', name, '--image', resolveImageName('e2e-ws'), '--memory', '512', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await waitFor(`${name} to serve HTTP`, () => readThroughProxy(name));

  const connection = await openProxySocket(name);

  ctx.stack.defer(() => {
    connection.socket.close();
  });

  const greeting = await connection.readMessage();

  await waitAwakePastIdle(name, Date.now());

  const readyState = connection.socket.readyState;

  connection.socket.close();

  await connection.closed;

  const slept = await waitFor(
    `${name} to sleep after the WebSocket closes`,
    async () => {
      const state = await readState(name);

      if (state !== 'sleeping') {
        throw new Error(`${name} is ${state}`);
      }

      return state;
    },
    { timeoutMs: (config.idleTimeoutS + 15) * 1000 },
  );

  expect({ greeting, readyState, slept }).toStrictEqual({
    greeting: 'hello',
    readyState: WebSocket.OPEN,
    slept: 'sleeping',
  });
});
