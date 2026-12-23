import { onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  COUNT_PORT,
  GUEST_FORWARD_CONTRACT,
} from '@impz/daemon/test-utils/vm/guest-forward-contract';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readImpToken, runShellInImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('reverse'), stack, client };
}

// the real agent on a real VM; guest-forward-contract.test.ts runs the same cases on the stand-in
test.each(GUEST_FORWARD_CONTRACT)('it $title', async (row) => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}${randomBytes(4).toString('hex')}`;

  await createReadyImp(ctx.client, { name, image: resolveImageName('e2e-git'), memoryMib: 256 });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  await runShellInImp(
    name,
    [
      String.raw`printf '#!/bin/sh\necho "got $(wc -c) bytes"\n' > /tmp/count`,
      'chmod +x /tmp/count',
      `setsid nc -lk -p ${String(COUNT_PORT)} -s 127.0.0.1 -e /tmp/count >/dev/null 2>&1 &`,
    ].join('\n'),
  );

  const sendFromImp = (port: number, body: string) =>
    runShellInImp(name, `printf %s '${body}' | nc 127.0.0.1 ${String(port)}`);

  await waitFor('the server in the imp', () => sendFromImp(COUNT_PORT, 'up'));

  const token = await readImpToken();

  await row.check({ url: instance.apiUrl, token, name, sendFromImp });
});
