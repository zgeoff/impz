import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readSessionOutput } from '@impz/e2e-harness/read-shape-template-keys';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  runImp,
  runShellInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('memory-forks'), stack, client };
}

test('it forks a running imp with its memory: the fork keeps what ran, drops its connections and takes a new hostname and machine ID, and the source goes on', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}source`;
  const fork = `${ctx.prefix}fork`;
  const factsScript = 'echo "$(hostname) $(cat /etc/machine-id)"';

  await runImp(
    'create',
    source,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));
  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fork));

  await waitForExec(source);
  await holdImp(source);

  // a sleep and a wake first, so the source tracks the pages it dirties
  await runImp('sleep', source, '--human');
  await waitForExec(source);

  // the agent writes a new machine ID only over a file that the image has
  await runShellInImp(source, 'echo 0123456789abcdef0123456789abcdef > /etc/machine-id && sync');

  // a value only the guest's memory holds, changed after the wake
  await runShellInImp(source, 'echo before > /dev/shm/value');
  await runShellInImp(source, 'echo changed > /dev/shm/value');

  // a process that runs through the fork, a listener, and a connection into it
  await runShellInImp(
    source,
    'nohup sh -c "while true; do sleep 1; done" >/dev/null 2>&1 & echo $! > /dev/shm/runner',
  );

  await runShellInImp(source, 'nohup nc -ll -p 9000 -e /bin/echo hello >/dev/null 2>&1 &');
  await runShellInImp(source, 'nohup nc -ll -p 9001 -e /bin/cat >/dev/null 2>&1 &');

  // The loop counts each answer that comes back over the connection, and notes when it ends. It
  // writes the count beside the file and renames it over, so a read never finds the file empty.
  // rate: one ping, then a 1 s pause, so answers keep coming back after the fork without a busy loop
  await runShellInImp(
    source,
    "nohup sh -c 'n=0; while :; do echo ping; sleep 1; done | nc 127.0.0.1 9001 | while read line; do n=$((n+1)); echo $n > /dev/shm/pongs.new; mv /dev/shm/pongs.new /dev/shm/pongs; done; echo ended > /dev/shm/connection' >/dev/null 2>&1 &",
  );

  await waitFor('the connection to carry an answer', async () => {
    const answers = await runShellInImp(source, 'cat /dev/shm/pongs 2>/dev/null || echo 0');

    expect(Number(answers)).toBeGreaterThan(0);
  });

  // an exec that is open when the fork is made
  const openExec = await startImp(['exec', source, '--', 'sleep', '600']);
  const sourceBefore = await runShellInImp(source, factsScript);
  const sourceBoot = await readSessionOutput(source);

  await ctx.client.imps.fork({ source, name: fork, memory: true });

  await assertState(fork, 'sleeping');

  // the vsock reset ends the exec stream of the source
  const openExecExit = await openExec.exited;

  expect(openExecExit).not.toBe(0);

  await runImp('wake', fork, '--human');
  await waitForExec(fork);

  const forkFacts = await runShellInImp(fork, factsScript);
  const forkBoot = await readSessionOutput(fork);

  const forkChecks = await runShellInImp(
    fork,
    [
      'echo value=$(cat /dev/shm/value)',
      'echo runner=$(kill -0 $(cat /dev/shm/runner) 2>/dev/null && echo alive || echo gone)',
      'echo listener=$(nc 127.0.0.1 9000 </dev/null)',
    ].join('; '),
  );

  // the connection that crossed the fork fails in the fork at once, not after a timeout
  await waitFor(
    'the fork to end the connection',
    async () => {
      const ended = await runShellInImp(fork, 'cat /dev/shm/connection 2>/dev/null || echo none');

      expect(ended).toBe('ended');
    },
    { timeoutMs: 5000 },
  );

  // the connection that crossed the fork goes on in the source: answers keep coming back
  const baseline = { answers: 0 };

  // Number('') is 0, so only a positive count is a baseline
  await waitFor('the source to read a count of answers', async () => {
    const answersText = await runShellInImp(source, 'cat /dev/shm/pongs');

    expect(answersText).toMatch(/^[1-9]\d*$/u);

    baseline.answers = Number(answersText);
  });

  const answersBefore = baseline.answers;

  await waitFor(
    'the source to keep answering on the connection',
    async () => {
      const answers = await runShellInImp(source, 'cat /dev/shm/pongs');

      expect(Number(answers)).toBeGreaterThan(answersBefore);
    },
    { timeoutMs: 15_000 },
  );

  const [sourceHost, sourceMachine] = sourceBefore.split(' ');
  const [forkHost, forkMachine] = forkFacts.split(' ');

  expect({
    forkChecks,
    isHostnameNew: forkHost !== sourceHost && forkHost === fork,
    isMachineIdNew: forkMachine !== sourceMachine,
    isBootIDNew: forkBoot.bootId !== sourceBoot.bootId,
  }).toStrictEqual({
    forkChecks: 'value=changed\nrunner=alive\nlistener=hello',
    isHostnameNew: true,
    isMachineIdNew: true,
    isBootIDNew: true,
  });

  // a fork through the CLI, which explain names once it has woken
  const cliFork = `${ctx.prefix}cli-fork`;

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, cliFork));

  await runImp('fork', source, cliFork, '--memory', '--human');
  await assertState(cliFork, 'sleeping');
  await runImp('wake', cliFork, '--human');
  await waitForExec(cliFork);

  const explained = await runImp('explain', cliFork, '--human');

  expect(explained).toContain('last boot   restored from a memory fork, with a new identity');

  // the source sleeps and wakes with the value that it had when the fork was made
  await runImp('sleep', source, '--human');

  const wokenValue = await runShellInImp(source, 'cat /dev/shm/value');

  expect(wokenValue).toBe('changed');
});
