import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { NoSessionError } from '@impz/client';
import { GUEST_SESSION_CONTRACT } from '@impz/daemon/test-utils/vm/guest-session-contract';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { stopFirecrackerHard } from '@impz/e2e-harness/instance';
import { listSessions } from '@impz/e2e-harness/list-sessions';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { assertState, createInstanceClient, runImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { openTerminal } from '@impz/e2e-harness/terminal';
import { waitAwakePastIdle } from '@impz/e2e-harness/wait-awake-past-idle';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';

// One stack for every release, so each terminal closes before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('sessions'), stack, client };
}

// the real agent on a real VM; guest-session-contract.test.ts runs the same cases on the stand-in
test.each(GUEST_SESSION_CONTRACT)('it $title', async (row) => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}${randomBytes(4).toString('hex')}`;

  await createReadyImp(ctx.client, { name, image: resolveImageName('e2e-bare'), memoryMib: 256 });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  await row.check({ client: ctx.client, name });
});

test('it tells a client that a killed VMM cost it its session, and names the recovery', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}killed`;

  const imp = await createReadyImp(ctx.client, {
    name,
    image: resolveImageName('e2e-bare'),
    memoryMib: 256,
  });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const exec = await ctx.client.openExec(name, ['sleep', '3600'], { tty: true, session: 'work' });
  const started = await exec.started;

  invariant(started.output.continuity === 'offsets');

  await stopFirecrackerHard(imp.id);

  const refusal = await waitFor('an attach after the kill', async () => {
    const attach = await ctx.client.openAttach(name, 'work');
    const attached = await toSettledResult(attach.started);

    invariant(attached.status === 'rejected');

    const reason = attached.reason;

    invariant(reason instanceof NoSessionError);

    return reason.data;
  });

  expect(refusal?.coldBoots.slice(0, 2)).toMatchObject([
    { cause: 'recovery' },
    { bootId: started.output.bootId },
  ]);
});

test('it keeps the imp awake while a detached session is busy, and lets it sleep once that session is killed', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}busy`;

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

  const idle = await openTerminal(['console', name]);

  ctx.stack.defer(() => idle.close());

  await idle.waitForText('# ');

  idle.type('\u001D');

  await idle.exited;

  const busy = await openTerminal(['console', name, '--session', 'busy']);

  ctx.stack.defer(() => busy.close());

  await busy.waitForText('# ');

  const typed = busy.readOutput().length;

  busy.type('echo spin-$((1+1)); while :; do :; done\n');

  await busy.waitForText('spin-2', typed);

  busy.type('\u001D');

  await busy.exited;

  const detached = Date.now();

  await waitAwakePastIdle(name, detached);
  await runImp('sessions', 'kill', name, 'busy', '--human');

  const sessions = await listSessions(name);

  expect(sessions.map((session) => session.name)).toStrictEqual(['main']);

  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'), {
    timeoutMs: (config.idleTimeoutS + 15) * 1000,
  });
});
