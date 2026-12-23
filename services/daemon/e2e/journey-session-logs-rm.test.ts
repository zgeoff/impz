import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { listSessionLogs, requireSessionLog } from '@impz/e2e-harness/list-session-logs';
import { openSessionSocket, requireOutput } from '@impz/e2e-harness/open-session-socket';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, runImp, tryImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

// Out of the fast groups: the read after log-rm once answered with the deleted log's output, and
// no rerun reproduced it.

// One stack for every release, so each session socket closes before its imp
// goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('session-logs-rm'), stack, client };
}

test('it keeps no log of a session started without log, and log-rm deletes the logs', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}rm`;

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

  const logged = await openSessionSocket({
    type: 'start',
    name,
    session: 'out',
    argv: ['sh', '-c', 'echo logged; exit 0'],
    tty: true,
    log: true,
  });

  ctx.stack.defer(() => {
    logged.close();
  });

  const loggedOutput = requireOutput(logged);

  logged.close();

  await waitFor('the logged session to end', async () => {
    const log = await requireSessionLog(name, loggedOutput.executionGeneration);

    if (log.state !== 'ended') {
      throw new Error(`the log is ${log.state}`);
    }
  });

  const plain = await openSessionSocket({
    type: 'start',
    name,
    session: 'plain',
    argv: ['sh', '-c', 'echo hi; exec sleep 3600'],
    tty: true,
  });

  ctx.stack.defer(() => {
    plain.close();
  });

  const plainOutput = requireOutput(plain);

  plain.close();

  const logs = await listSessionLogs(name);
  const removed = await runImp('sessions', 'remove-log', name, '--human');
  const after = await listSessionLogs(name);

  const missing = await tryImp([
    'sessions',
    'read-log',
    name,
    'out',
    loggedOutput.executionGeneration,
  ]);

  expect(plainOutput.log).toBeUndefined();
  expect(logs.map((log) => log.session)).toStrictEqual(['out']);
  expect(removed).toBe(`deleted 1 session logs of ${name}\n`);
  expect(after).toStrictEqual([]);

  expect(missing).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: expect.toInclude('no log of session out'),
  });
});
