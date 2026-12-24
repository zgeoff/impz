import { onTestFinished, test } from 'bun:test';
import { createImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { runLocalCommand } from '@impz/testing/stand-in/run-local-command';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { GUEST_SESSION_CONTRACT } from './guest-session-contract';

// the stand-in guest, whose programs run on this machine
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { guest: { exec: runLocalCommand } });

  await harness.createTestImage('ubuntu');

  const client = createImpClient({ url: harness.url, token: TEST_TOKEN });

  return { client };
}

test.each(GUEST_SESSION_CONTRACT)('it $title', async (row) => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'box' });

  await row.check({ client: ctx.client, name: 'box' });
});
