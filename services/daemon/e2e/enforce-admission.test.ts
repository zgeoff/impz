import { expect, onTestFinished, test } from 'bun:test';
import { waitForOperation } from '@impz/client';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, requireImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('admission'), stack, client };
}

test('it sleeps an idle guest to boot another on a full host', async () => {
  const ctx = await setupTest();

  const image = resolveImageName('e2e-tiny');
  const idle = `${ctx.prefix}maple`;
  const next = `${ctx.prefix}pine`;

  // Each boot reserves the entire budget. Even the idle VM's resident pages block the next boot.
  const first = await createReadyImp(ctx.client, { name: idle, image, memoryMib: 512 });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  const before = await ctx.client.system.info();
  const snapshot = await ctx.client.events.snapshot();

  const cursor = snapshot.position;

  expect(before.ramBudgetMib - (before.host?.hugePool?.totalMib ?? 0)).toBe(512);
  expect(first.state).toBe('running');

  const started = await ctx.client.imps.create({ name: next, image, memoryMib: 512 });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, next));

  const ended = await waitForOperation(ctx.client, started.operationID ?? '');

  expect(ended).toMatchObject({ kind: 'imp.create', state: 'succeeded' });

  await waitForExec(next);

  const previous = await requireImp(idle);

  expect(previous).toMatchObject({ id: first.id, state: 'sleeping' });

  await waitFor('the governor to record the sleep for this boot', async () => {
    const page = await ctx.client.events.list({ after: cursor.after, logId: cursor.logId });

    const sleep = page.events.find(
      (event) =>
        event.ev === 'GovernorDecision' && event.decision === 'slept' && event.impId === first.id,
    );

    expect(sleep).toMatchObject({ trigger: `to make room for ${next}` });
  });
});
