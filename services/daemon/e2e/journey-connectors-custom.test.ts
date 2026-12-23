import { expect, onTestFinished, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  buildBrokerUpstreams,
  readBrokerAudit,
  removeBrokerUpstreams,
  writeBrokerUpstreams,
} from '@impz/e2e-harness/broker-upstreams';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readContainerGateway, runInContainer } from '@impz/e2e-harness/instance';
import { readSleepMemoryPath } from '@impz/e2e-harness/read-sleep-memory-path';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent, removeSecretIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, runShellInImp, tryImp } from '@impz/e2e-harness/run-imp';
import { startStubUpstream } from '@impz/e2e-harness/start-stub-upstream';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import * as z from 'zod';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const gateway = await readContainerGateway();

  return { prefix: getSuitePrefix('connectors'), stack, client, gateway };
}

test('it signs an oauth secret in, rotates its tokens on a forced refresh, refuses a websocket upgrade, and leaves no token in the guest', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}oauth`;
  const secret = `${ctx.prefix}oa`;

  const upstream = await startStubUpstream(ctx.gateway, `e2e-${randomUUID()}`);

  ctx.stack.defer(() => upstream.stop());

  await writeBrokerUpstreams(
    buildBrokerUpstreams(upstream.caPem, upstream.origin, [
      'api.oauth-e2e.test',
      'auth.oauth-e2e.test',
    ]),
  );

  ctx.stack.defer(() => removeBrokerUpstreams());

  await runImp('create', name, '--image', resolveImageName('base'), '--memory', '1g', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const added = await tryImp(
    [
      'secrets',
      'add',
      secret,
      '--kind',
      'oauth',
      '--hosts',
      'api.oauth-e2e.test',
      '--token-url',
      'https://auth.oauth-e2e.test/oauth/token',
      '--client-id',
      upstream.oauth.clientId,
      '--token-format',
      'json',
      '--human',
    ],
    { stdin: `${upstream.oauth.firstRefreshToken}\n` },
  );

  registerRemoval(ctx.stack, config.keep, () => removeSecretIfPresent(ctx.client, secret));

  await runImp('grants', 'add', name, secret, '--human');

  const MeSchema = z.object({ generation: z.number(), authorized: z.boolean() });

  const signedIn = await runShellInImp(
    name,
    'curl -sS --fail https://api.oauth-e2e.test/oauth-e2e/me',
  );

  const listed = await runImp('secrets', 'list', '--human');

  expect(added).toStrictEqual({
    exitCode: 0,
    stdout: expect.toInclude('ready until'),
    stderr: expect.toInclude(`${secret} signed in`),
  });

  expect(MeSchema.parse(JSON.parse(signedIn))).toStrictEqual({ generation: 1, authorized: true });
  expect(listed).toContain(secret);
  expect(listed).toContain('ready until');
  expect(listed).not.toContain('e2e-refresh');
  expect(listed).not.toContain('e2e-access');

  await runImp('secrets', 'refresh', secret, '--human');

  const rotated = await runShellInImp(
    name,
    'curl -sS --fail https://api.oauth-e2e.test/oauth-e2e/me',
  );

  const [first, second] = upstream.oauth.refreshTokens();

  expect(MeSchema.parse(JSON.parse(rotated))).toStrictEqual({ generation: 2, authorized: true });
  expect(upstream.oauth.exchange(first ?? '')).toBe(400);
  expect(upstream.oauth.refreshTokens()).toHaveLength(3);
  expect(second).toBeString();

  const upgrade = await runShellInImp(
    name,
    "curl -sS -i -H 'Connection: Upgrade' -H 'Upgrade: websocket' https://api.oauth-e2e.test/oauth-e2e/me",
  );

  expect(upgrade).toContain('426');
  expect(upgrade).toContain('websocket upgrades are not supported through the broker');

  const tokens = [...upstream.oauth.accessTokens(), ...upstream.oauth.refreshTokens()];

  const env = await runShellInImp(name, 'env');

  // A token on a command line would sit in the guest's memory, which the check
  // below looks through.
  const onDisk = await runShellInImp(
    name,
    `grep -rIl -F -e e2e-access- -e e2e-refresh- / --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 2>/dev/null | head -5; true`,
  );

  await runImp('sleep', name, '--human');

  const memoryPath = await readSleepMemoryPath(name);

  const inMemory = await Promise.all(
    tokens.map(async (value) => {
      const found = await runInContainer(['grep', '-c', '-a', value, memoryPath]);

      return found.stdout.trim();
    }),
  );

  await holdImp(name);

  const woken = await runShellInImp(
    name,
    'curl -sS --fail https://api.oauth-e2e.test/oauth-e2e/me',
  );

  expect(tokens.length).toBeGreaterThan(4);
  expect(tokens).toSatisfyAll((value: string) => !env.includes(value));
  expect(onDisk.trim()).toBe('');
  expect(inMemory).toSatisfyAll((count: string) => count === '0');
  expect(MeSchema.parse(JSON.parse(woken)).authorized).toBeTrue();
});

test('it reaches a service with no public name over plain http through a secret with an upstream', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}svc`;
  const secret = `${ctx.prefix}up`;
  const token = `e2e-${randomUUID()}`;

  const upstream = await startStubUpstream(ctx.gateway, token);

  ctx.stack.defer(() => upstream.stop());

  await runImp('create', name, '--image', resolveImageName('base'), '--memory', '1g', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const added = await tryImp(
    [
      'secrets',
      'add',
      secret,
      '--kind',
      'static',
      '--hosts',
      'svc.imp.internal',
      '--upstream',
      upstream.plainOrigin,
      '--human',
    ],
    { stdin: `${token}\n` },
  );

  registerRemoval(ctx.stack, config.keep, () => removeSecretIfPresent(ctx.client, secret));

  await runImp('grants', 'add', name, secret, '--human');

  const seenBefore = upstream.seen.length;

  const body = await runShellInImp(
    name,
    'OP_CONNECT_TOKEN=imp-broker-placeholder; curl -sS --fail -H "Authorization: Bearer $OP_CONNECT_TOKEN" https://svc.imp.internal/svc-e2e/me',
  );

  const audit = await readBrokerAudit(name);
  const listed = await runImp('secrets', 'list', '--human');

  expect(added).toStrictEqual({
    exitCode: 0,
    stdout: expect.toInclude(upstream.plainOrigin),
    stderr: expect.toBeString(),
  });

  expect(JSON.parse(body)).toStrictEqual({ authorized: true });

  expect(upstream.seen.slice(seenBefore)).toStrictEqual([
    { method: 'GET', path: '/svc-e2e/me', authorization: `Bearer ${token}` },
  ]);

  expect(audit.find((entry) => entry.host === 'svc.imp.internal')).toMatchObject({
    path: '/svc-e2e/me',
    status: 200,
    secret,
  });

  expect(listed).toContain(`svc.imp.internal -> ${upstream.plainOrigin}`);
});
