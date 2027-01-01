import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readContainerGateway, readImpdPid, runInContainer } from '@impz/e2e-harness/instance';
import { waitForImpd } from '@impz/e2e-harness/plan-chaos-round';
import { readSessionOutput } from '@impz/e2e-harness/read-shape-template-keys';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  listImps,
  requireImp,
  runImp,
  runShellInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { startStubPrivateService } from '@impz/e2e-harness/start-stub-private-service';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';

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

  // the agent writes a new machine ID only over a file that the image has, and the other file tells
  // the disk of the fork from the one that the source writes on
  await runShellInImp(
    source,
    'echo 0123456789abcdef0123456789abcdef > /etc/machine-id && echo captured > /fork-disk && sync',
  );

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

  const forkStarted = performance.now();

  await ctx.client.imps.fork({ source, name: fork, memory: true, waitSeconds: 25 });

  writeMetric('memoryForkMs', Math.round(performance.now() - forkStarted));

  await assertState(fork, 'sleeping');

  // the vsock reset ends the exec stream of the source
  const openExecExit = await openExec.exited;

  expect(openExecExit).not.toBe(0);

  await runShellInImp(source, 'echo source-after-fork > /fork-disk && sync');

  const wakeStarted = performance.now();

  await ctx.client.imps.wake({ name: fork, waitSeconds: 25 });

  writeMetric('memoryForkFirstWakeMs', Math.round(performance.now() - wakeStarted));

  await waitForExec(fork);

  const forkFacts = await runShellInImp(fork, factsScript);
  const forkBoot = await readSessionOutput(fork);

  // the page cache came with the memory, so it goes before the read of the fork's own disk
  const forkChecks = await runShellInImp(
    fork,
    [
      'echo 1 > /proc/sys/vm/drop_caches || exit 1',
      'echo value=$(cat /dev/shm/value)',
      'echo disk=$(cat /fork-disk)',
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
    isBootIDNew: forkBoot.bootID !== sourceBoot.bootID,
  }).toStrictEqual({
    forkChecks: 'value=changed\ndisk=captured\nrunner=alive\nlistener=hello',
    isHostnameNew: true,
    isMachineIdNew: true,
    isBootIDNew: true,
  });

  await runShellInImp(fork, 'echo fork-after-wake > /fork-disk && sync');

  // a fork through the CLI, which wakes with the source's memory
  const cliFork = `${ctx.prefix}cli-fork`;

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, cliFork));

  await runImp('fork', source, cliFork, '--memory', '--human');
  await assertState(cliFork, 'sleeping');
  await runImp('wake', cliFork, '--human');
  await waitForExec(cliFork);

  const cliForkValue = await runShellInImp(cliFork, 'cat /dev/shm/value');

  expect(cliForkValue).toBe('changed');

  // the source sleeps and wakes with the value that it had when the fork was made
  await runImp('sleep', source, '--human');

  const wokenValues = await runShellInImp(
    source,
    'echo 1 > /proc/sys/vm/drop_caches && cat /dev/shm/value /fork-disk',
  );

  expect(wokenValues).toBe('changed\nsource-after-fork');
});

test('it gives a memory fork its own machine ID before its network opens', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}id-source`;
  const fork = `${ctx.prefix}id-fork`;

  const gateway = await readContainerGateway();

  const listener = startStubPrivateService(gateway);

  ctx.stack.defer(() => {
    listener.stop();
  });

  await runImp(
    'create',
    source,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '256',
    '--policy',
    'box',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));
  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fork));

  await waitForExec(source);
  await holdImp(source);
  await runShellInImp(source, 'echo 0123456789abcdef0123456789abcdef > /etc/machine-id && sync');

  // Each time the guest gets through to the listener, it notes the machine ID that it then has. The
  // policy of the source lets nothing through, so only the fork ever writes the file.
  await runShellInImp(
    source,
    `nohup sh -c 'while :; do echo | nc -w 1 ${gateway} ${String(listener.port)} >/dev/null 2>&1 && cat /etc/machine-id >> /dev/shm/reached; done' >/dev/null 2>&1 &`,
  );

  await ctx.client.imps.fork({ source, name: fork, memory: true, waitSeconds: 25 });
  await ctx.client.imps.setPolicy({ name: fork, policy: { mode: 'open' } });
  await ctx.client.imps.wake({ name: fork, waitSeconds: 25 });

  await waitForExec(fork);

  await waitFor('the fork to reach the listener', async () => {
    const reached = await runShellInImp(fork, 'cat /dev/shm/reached 2>/dev/null || true');

    expect(reached).not.toBe('');
  });

  const reachedIDs = await runShellInImp(fork, 'sort -u /dev/shm/reached');
  const forkID = await runShellInImp(fork, 'cat /etc/machine-id');
  const sourceReached = await runShellInImp(source, 'cat /dev/shm/reached 2>/dev/null || true');

  expect({ reachedIDs, sourceReached }).toStrictEqual({ reachedIDs: forkID, sourceReached: '' });
  expect(forkID).not.toBe('0123456789abcdef0123456789abcdef');
});

test('it lets the paused source of a memory fork run on when impd dies while the memory is written, and leaves no fork', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}cut-source`;
  const fork = `${ctx.prefix}cut-fork`;

  await runImp(
    'create',
    source,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '1024',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));
  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fork));

  await waitForExec(source);
  await holdImp(source);

  // a guest that wakes from its memory tracks the pages it writes, and a cut snapshot can lose them
  await runImp('sleep', source, '--human');
  await waitForExec(source);

  // enough written memory that the snapshot takes longer than the kill
  await runShellInImp(
    source,
    'echo before-the-cut > /dev/shm/value && dd if=/dev/zero of=/dev/shm/ballast bs=1M count=400 2>/dev/null',
  );

  // a process that counts for as long as the guest runs
  // rate: one count, then a 1 s pause, so the count shows a running guest without a busy loop
  await runShellInImp(
    source,
    "nohup sh -c 'n=0; while :; do n=$((n+1)); echo $n > /dev/shm/count.new; mv /dev/shm/count.new /dev/shm/count; sleep 1; done' >/dev/null 2>&1 &",
  );

  const sourceBoot = await readSessionOutput(source);
  const imp = await requireImp(source);
  const impdPid = await readImpdPid();

  invariant(impdPid !== null, 'no impd runs');

  const forking = toSettledResult(ctx.client.imps.fork({ source, name: fork, memory: true }));

  // impd writes the marker once the guest is paused, right before Firecracker writes the memory
  const killing = await runInContainer([
    'timeout',
    '40',
    'sh',
    '-c',
    `until [ -e /var/lib/imp/imps/${imp.id}/snapshot/mem.base-lost ]; do :; done; kill -9 ${impdPid}`,
  ]);

  const cut = await forking;

  await waitForImpd();
  await waitForExec(source);

  const countBefore = await runShellInImp(source, 'cat /dev/shm/count');

  await waitFor('the source to go on counting', async () => {
    const count = await runShellInImp(source, 'cat /dev/shm/count');

    expect(Number(count)).toBeGreaterThan(Number(countBefore));
  });

  const recoveredBoot = await readSessionOutput(source);

  // the next sleep still saves what the guest wrote before the cut
  await runImp('sleep', source, '--human');

  const wokenValue = await runShellInImp(source, 'cat /dev/shm/value');
  const wokenCount = await runShellInImp(source, 'cat /dev/shm/count');

  await waitFor('the woken source to go on counting', async () => {
    const count = await runShellInImp(source, 'cat /dev/shm/count');

    expect(Number(count)).toBeGreaterThan(Number(wokenCount));
  });

  const imps = await listImps();

  expect({
    killExit: killing.exitCode,
    fork: cut.status,
    isBootKept: recoveredBoot.bootID === sourceBoot.bootID,
    wokenValue,
    imps: imps.map((row) => row.name).filter((name) => name.startsWith(`${ctx.prefix}cut-`)),
  }).toStrictEqual({
    killExit: 0,
    fork: 'rejected',
    isBootKept: true,
    wokenValue: 'before-the-cut',
    imps: [source],
  });
});
