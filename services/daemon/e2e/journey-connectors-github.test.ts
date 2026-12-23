import { expect, onTestFinished, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  buildBrokerUpstreams,
  buildSlotGateway,
  removeBrokerUpstreams,
  writeBrokerUpstreams,
} from '@impz/e2e-harness/broker-upstreams';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readContainerGateway, runInContainer } from '@impz/e2e-harness/instance';
import { readSleepMemoryPath } from '@impz/e2e-harness/read-sleep-memory-path';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent, removeSecretIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, requireImp, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import { startStubUpstream } from '@impz/e2e-harness/start-stub-upstream';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const gateway = await readContainerGateway();

  return { prefix: getSuitePrefix('connectors'), stack, client, gateway };
}

test('it tunnels hosts without a grant, and lets nothing inside be reached', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}tun`;
  const neighbour = `${ctx.prefix}next`;
  const secret = `${ctx.prefix}gh-tunnel`;
  const token = `e2e-${randomUUID()}`;

  const upstream = await startStubUpstream(ctx.gateway, token);

  ctx.stack.defer(() => upstream.stop());

  await writeBrokerUpstreams(
    buildBrokerUpstreams(upstream.caPem, upstream.origin, ['github.com', 'api.github.com']),
  );

  ctx.stack.defer(() => removeBrokerUpstreams());

  await runImp('create', name, '--image', resolveImageName('base'), '--memory', '1g', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  await ctx.client.secrets.add({ name: secret, preset: 'github', value: token });

  registerRemoval(ctx.stack, config.keep, () => removeSecretIfPresent(ctx.client, secret));

  await runImp('grants', 'add', name, secret, '--human');

  await runImp(
    'create',
    neighbour,
    '--image',
    resolveImageName('base'),
    '--memory',
    '512m',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, neighbour));

  await waitForExec(neighbour);

  const outside = await runShellInImp(
    name,
    'curl -sS -o /dev/null -w "%{http_code}" https://example.com/',
  );

  const container = await runInContainer(['hostname', '-i']);

  const containerIp = container.stdout.trim().split(' ')[0] ?? '';

  const api = await runShellInImp(
    name,
    `curl -s -o /dev/null -w "%{http_code}" --max-time 20 -p -x "$HTTPS_PROXY" http://${containerIp}:7070/health || true`,
  );

  const next = await requireImp(neighbour);

  const other = await runShellInImp(
    name,
    `curl -s -o /dev/null -w "%{http_code}" --max-time 20 -x http://${buildSlotGateway(next.slot)}:7081 https://api.github.com/user || true`,
  );

  expect(outside).toBe('200');
  expect(api).not.toBe('200');
  expect(other).toBe('000');
});

test('it leaves no secret in the memory of a slept guest, which still gets the broker once woken', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}mem`;
  const secret = `${ctx.prefix}gh-memory`;
  const token = `e2e-${randomUUID()}`;

  const upstream = await startStubUpstream(ctx.gateway, token);

  ctx.stack.defer(() => upstream.stop());

  await writeBrokerUpstreams(
    buildBrokerUpstreams(upstream.caPem, upstream.origin, ['github.com', 'api.github.com']),
  );

  ctx.stack.defer(() => removeBrokerUpstreams());

  await runImp('create', name, '--image', resolveImageName('base'), '--memory', '1g', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  await ctx.client.secrets.add({ name: secret, preset: 'github', value: token });

  registerRemoval(ctx.stack, config.keep, () => removeSecretIfPresent(ctx.client, secret));

  await runImp('grants', 'add', name, secret, '--human');

  const before = await runShellInImp(name, 'curl -sS --fail https://api.github.com/user');

  await runImp('sleep', name, '--human');

  const memoryPath = await readSleepMemoryPath(name);
  const found = await runInContainer(['grep', '-c', '-a', token, memoryPath]);

  await holdImp(name);

  const after = await runShellInImp(name, 'curl -sS --fail https://api.github.com/user');

  expect(JSON.parse(before)).toStrictEqual({ authorized: true });
  expect(found.stdout.trim()).toBe('0');
  expect(JSON.parse(after)).toStrictEqual({ authorized: true });
});
