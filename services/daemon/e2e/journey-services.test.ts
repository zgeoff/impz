import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { listServices, waitForServicePid } from '@impz/e2e-harness/list-services';
import { readThroughProxy, sendProxyRequest } from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  readState,
  runImp,
  runInImp,
  runShellInImp,
  startImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { readText } from '@impz/e2e-harness/start-proxy';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

// One stack for every release, so a follow stops before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('services'), stack, client };
}

test('it runs an added service through logs, a restart, a sleep, a reboot and a remove', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}life`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await runShellInImp(name, 'mkdir -p /srv/www && echo hello from a service > /srv/www/index.html');

  await runImp(
    'services',
    'add',
    name,
    'web',
    '--env',
    'GREETING=hi',
    '--human',
    '--',
    'busybox',
    'httpd',
    '-f',
    '-vv',
    '-p',
    '8080',
    '-h',
    '/srv/www',
  );

  const firstPid = await waitForServicePid(name, 'web', null);
  const body = await waitFor('the service to answer', () => readThroughProxy(name));
  const file = await runInImp(name, 'cat', '/etc/imp/services.d/web.json');
  const added = await listServices(name);

  const written: unknown = JSON.parse(file);

  expect(body).toBe('hello from a service');
  expect(written).toMatchObject({ env: ['GREETING=hi'], source: 'api' });
  expect(written).not.toHaveProperty('name');

  expect(added).toStrictEqual([
    {
      name: 'web',
      state: 'running',
      pid: firstPid,
      restarts: 0,
      argv: ['busybox', 'httpd', '-f', '-vv', '-p', '8080', '-h', '/srv/www'],
      envKeys: ['GREETING'],
      source: 'api',
      root: true,
    },
  ]);

  const logs = await runImp('services', 'logs', name, 'web', '--human');
  const follow = await startImp(['services', 'logs', name, 'web', '-f', '-n', '0', '--human']);

  const followed = readText(follow.stdout);

  ctx.stack.defer(async () => {
    follow.kill();

    await follow.exited;

    await followed.stop();
  });

  const marker = `/followed-${String(Date.now())}`;

  // A request before the follow starts may land in the tail it skips, so the
  // request goes again until one shows.
  await waitFor('the follow to print a request', async () => {
    await sendProxyRequest(name, marker);

    if (!followed.read().includes(marker)) {
      throw new Error(`printed so far: ${JSON.stringify(followed.read())}`);
    }
  });

  const all = await runImp('services', 'logs', name, '--human');

  expect(logs).toContain(': GET /');
  expect(all).toMatch(/^web \| /mu);

  await runImp('services', 'restart', name, 'web', '--human');

  const restartedPid = await waitForServicePid(name, 'web', firstPid);
  const restarted = await readThroughProxy(name);

  expect(restarted).toBe('hello from a service');

  await runImp('sleep', name, '--human');

  const asleep = await listServices(name);
  const asleepState = await readState(name);
  const woken = await readThroughProxy(name);
  const awake = await listServices(name);

  expect(asleep.map((service) => [service.name, service.pid])).toStrictEqual([
    ['web', restartedPid],
  ]);

  expect(asleepState).toBe('sleeping');
  expect(woken).toBe('hello from a service');
  expect(awake[0]?.pid).toBe(restartedPid);

  // the sleep cut the follow's connection, and the wake gives it a new one
  const afterWake = `/after-wake-${String(Date.now())}`;

  await sendProxyRequest(name, afterWake);

  await waitFor('the follow to print the request after the wake', () => {
    if (!followed.read().includes(`: GET ${afterWake}`)) {
      throw new Error(`printed so far: ${JSON.stringify(followed.read())}`);
    }
  });

  follow.kill();

  await follow.exited;

  await followed.stop();

  expect(followed.read().split(`: GET ${afterWake}`)).toHaveLength(2);

  await runImp('stop', name, '--human');
  await runImp('start', name, '--human');
  await waitForServicePid(name, 'web', null);

  const rebooted = await waitFor('the service after a reboot', () => readThroughProxy(name));

  expect(rebooted).toBe('hello from a service');

  await runImp('services', 'remove', name, 'web', '--human');

  const removed = await listServices(name);
  const files = await runInImp(name, 'ls', '/etc/imp/services.d');
  const response = await sendProxyRequest(name);
  const kept = await runImp('services', 'logs', name, 'web', '--human');
  const again = await tryImp(['services', 'remove', name, 'web', '--human']);

  expect(removed).toStrictEqual([]);
  expect(files).toBe('');
  expect(response.ok).toBe(false);
  expect(kept).toContain(': GET /');

  expect(again).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: expect.toInclude('not found'),
  });
});
