import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { openProxySocket } from '@impz/e2e-harness/open-proxy-socket';
import { sendProxyRequest } from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('sleep'), stack, client };
}

test('it answers 404 for an unknown imp, and 502 when nothing in the imp listens', async () => {
  const ctx = await setupTest();

  // e2e-bare serves nothing on the imp's http port.
  const name = `${ctx.prefix}quiet`;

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

  const unknown = await sendProxyRequest(`${ctx.prefix}nope`);
  const refused = await sendProxyRequest(name);

  expect(unknown.status).toBe(404);
  expect(refused.status).toBe(502);

  await expect(openProxySocket(name)).rejects.toThrow(/closed/u);
});
