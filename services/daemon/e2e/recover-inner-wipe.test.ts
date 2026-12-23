import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listCheckpoints,
  readState,
  runImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import {
  holdImp,
  readGuestFile,
  waitForExec,
  writeGuestFile,
} from '@impz/e2e-harness/wait-for-exec';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('inner'), stack, client };
}

test('it keeps the agent answering after rm -rf / inside, and a checkpoint restores the disk', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}rmrf`;

  await runImp('create', name, '--image', resolveImageName('e2e-tiny'), '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);
  await writeGuestFile(name, '/root/marker', 'kept');
  await runImp('checkpoints', 'create', name, '--human');

  const [checkpoint] = await listCheckpoints(name);

  invariant(checkpoint);

  await tryImp(['exec', name, '--', 'sh', '-c', 'rm -rf /* 2>/dev/null']);

  const started = Date.now();

  const broken = await tryImp(['exec', name, '--', 'true']);

  const tookMs = Date.now() - started;

  const state = await readState(name);

  expect(broken).toStrictEqual({
    exitCode: 127,
    stdout: '',
    stderr: expect.toInclude('EXEC_FAILED'),
  });

  expect(tookMs).toBeLessThan(10_000);
  expect(state).toBe('running');

  const left = await runImp('exec', '--agent', name, '--', 'ls', '-A', '/user');

  const events = await runImp(
    'exec',
    '--agent',
    name,
    '--',
    'cat',
    '/sys/fs/cgroup/user/cgroup.events',
  );

  expect(left.split('\n')).not.toContain('etc');
  expect(events).toContain('populated');

  await runImp('checkpoints', 'restore', name, checkpoint.id, '--human');
  await waitForExec(name);

  const marker = await readGuestFile(name, '/root/marker');

  expect(marker).toBe('kept');
});

test('it still stops and removes an imp whose disk was wiped', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}gone`;

  await runImp('create', name, '--image', resolveImageName('e2e-tiny'), '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await tryImp(['exec', name, '--', 'sh', '-c', 'rm -rf /* 2>/dev/null']);
  await runImp('stop', name, '--human');

  const state = await readState(name);

  expect(state).toBe('stopped');

  const removed = await tryImp(['remove', name, '--human']);

  expect(removed.exitCode, removed.stderr).toBe(0);
});
