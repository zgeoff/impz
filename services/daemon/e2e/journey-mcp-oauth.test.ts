import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent, removeOAuthClientIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import {
  buildRouteOrigin,
  enrollPasskey,
  openRouteMcp,
  runSignIn,
  sendMcp,
} from '@impz/e2e-harness/run-sign-in';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  const origin = buildRouteOrigin(instance);

  const catcher = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/*': () => new Response('signed in') },
  });

  stack.defer(() => catcher.stop(true));

  return {
    prefix: getSuitePrefix('mcp-oauth'),
    stack,
    client,
    origin,
    redirect: `http://127.0.0.1:${String(catcher.port)}/callback`,
  };
}

test('it stops the command a grant runs when the grant is revoked, then answers 401', async () => {
  const ctx = await setupTest();

  const box = `${ctx.prefix}stop-box`;
  const clientName = `${ctx.prefix}stop-conn`;

  await runImp(
    'create',
    box,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, box));

  await waitForExec(box);

  const added = await ctx.client.oauth.clients.add({
    name: clientName,
    redirectUris: [ctx.redirect],
  });

  registerRemoval(ctx.stack, config.keep, () => removeOAuthClientIfPresent(ctx.client, clientName));

  const authenticator = await enrollPasskey(ctx.origin);

  registerRemoval(ctx.stack, config.keep, async () => {
    await ctx.client.oauth.passkeys.delete({ id: authenticator.credentialID });
  });

  const tokens = await runSignIn({
    origin: ctx.origin,
    clientId: added.clientId,
    redirect: ctx.redirect,
    authenticator,
    scopes: ['read', 'exec'],
    imps: `${ctx.prefix}*`,
  });

  const session = await openRouteMcp(ctx.origin, tokens.access_token);

  const call = sendMcp({
    origin: ctx.origin,
    bearer: tokens.access_token,
    session,
    method: 'tools/call',
    params: {
      name: 'imp_exec',
      arguments: { imp: box, command: 'sleep 120', timeoutSeconds: 180 },
    },
  });

  await waitFor('the command to start', async () => {
    const processes = await runImp('exec', box, '--', 'ps');

    if (!processes.includes('sleep 120')) {
      throw new Error('no sleep 120 yet');
    }
  });

  const grants = await ctx.client.oauth.grants.list();

  const grant = grants.find((listed) => listed.client === clientName);

  invariant(grant);

  const started = Date.now();

  await runImp('auth', 'grant', 'remove', grant.id, '--human');

  const settled = await toSettledResult(call);

  const answered =
    settled.status === 'fulfilled' && JSON.stringify(settled.value.body).includes('"result"');

  const elapsedMs = Date.now() - started;

  const after = await sendMcp({
    origin: ctx.origin,
    bearer: tokens.access_token,
    session,
    method: 'ping',
  });

  const processes = await runImp('exec', box, '--', 'ps');

  expect(answered).toBeFalse();
  expect(elapsedMs).toBeLessThan(30_000);
  expect(after.status).toBe(401);
  expect(processes).not.toContain('sleep 120');
});
