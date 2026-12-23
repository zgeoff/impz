import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { requireSessionLog } from '@impz/e2e-harness/list-session-logs';
import { openSessionSocket, requireOutput } from '@impz/e2e-harness/open-session-socket';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  readState,
  runImp,
  runInImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';

// One stack for every release, so each session socket closes before its imp
// goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('session-logs'), stack, client };
}

test('it keeps all of a logged session past the ring, a sleep and a wake, the exit, a stop and a restore', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}a`;
  const mib = 1_048_576;
  const tail = 1000;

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

  const opening = performance.now();

  const producer = await openSessionSocket({
    type: 'start',
    name,
    session: 'out',
    argv: [
      'sh',
      '-c',
      [
        'stty -opost -echo',
        `head -c ${String(mib)} /dev/zero | tr '\\0' x`,
        'while [ ! -e /tmp/go ]; do sleep 0.2; done',
        `head -c ${String(tail)} /dev/zero | tr '\\0' y`,
        'exit 7',
      ].join('; '),
    ],
    tty: true,
    log: true,
  });

  ctx.stack.defer(() => {
    producer.close();
  });

  const started = requireOutput(producer);

  producer.close();

  const full = await waitFor('the whole 1 MiB in the log', async () => {
    const log = await requireSessionLog(name, started.executionGeneration);

    if (log.logEnd !== mib) {
      throw new Error(`the log ends at ${String(log.logEnd)}`);
    }

    return log;
  });

  writeMetric('session_log_mib_ms', Math.round(performance.now() - opening));

  const read = await runImp('sessions', 'read-log', name, 'out');

  expect(started.log).toStrictEqual({ enabled: true });
  expect(full).toMatchObject({ session: 'out', state: 'live', logStart: 0, bytes: mib });
  expect(read).toBe('x'.repeat(mib));

  await runImp('sleep', name, '--human');
  await assertState(name, 'sleeping');
  await runInImp(name, 'touch', '/tmp/go');

  const ended = await waitFor('the exit in the log', async () => {
    const log = await requireSessionLog(name, started.executionGeneration);

    if (log.state !== 'ended') {
      throw new Error(`the log is ${log.state}`);
    }

    return log;
  });

  const tailRead = await runImp('sessions', 'read-log', name, 'out', '--from', String(mib));

  expect(ended).toMatchObject({
    logStart: 0,
    logEnd: mib + tail,
    end: mib + tail,
    exitCode: 7,
    complete: true,
  });

  expect(tailRead).toBe('y'.repeat(tail));

  await runImp('stop', name, '--human');

  const stoppedRead = await runImp(
    'sessions',
    'read-log',
    name,
    'out',
    started.executionGeneration,
    '--from',
    '0',
  );

  const stoppedState = await readState(name);

  expect(stoppedRead).toBe(`${'x'.repeat(mib)}${'y'.repeat(tail)}`);
  expect(stoppedState).toBe('stopped');

  await runImp('start', name, '--human');
  await runImp('checkpoints', 'create', name, 'before', '--human');
  await runImp('checkpoints', 'restore', name, 'before', '--human');

  const restored = await requireSessionLog(name, started.executionGeneration);

  expect(restored.complete).toBeTrue();
  expect(restored.logEnd).toBe(mib + tail);
});
