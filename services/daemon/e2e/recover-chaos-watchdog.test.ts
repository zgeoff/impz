import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, runDevScript, runInContainer } from '@impz/e2e-harness/instance';
import { checkMemoryKept, startMemoryProof } from '@impz/e2e-harness/memory-proof';
import {
  collectStrayVms,
  listContainerVms,
  readLoopDevices,
  waitForImpd,
} from '@impz/e2e-harness/plan-chaos-round';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listImps,
  requireImp,
  runImp,
  runInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  // A watchdog this short would trip during the seeded kill rounds, so each test reboots into it.
  const startWatchdog = async (action: string) => {
    await runDevScript('reboot', instance, {
      IMP_JAILER: 'true',
      IMP_WATCHDOG_ACTION: action,
      IMP_WATCHDOG_TIMEOUT_S: '10',
    });

    stack.defer(() => runDevScript('reboot'));

    await waitForImpd();
  };

  const createHeldImp = async (name: string) => {
    await runImp(
      'create',
      name,
      '--image',
      resolveImageName('e2e-bare'),
      '--memory',
      '512',
      '--human',
    );

    registerRemoval(stack, config.keep, () => removeImpIfPresent(client, name));

    await waitForExec(name);
    await holdImp(name);

    const waitForColdBoot = () =>
      waitFor(
        `${name} to boot cold by the watchdog`,
        async () => {
          const current = await requireImp(name);

          expect(current.coldBootReason).toContain('watchdog');
        },
        { timeoutMs: 120_000 },
      );

    return { waitForColdBoot };
  };

  return { prefix: getSuitePrefix('chaos'), stack, client, startWatchdog, createHeldImp };
}

test.each([
  { action: 'restart', keptMemory: undefined },
  { action: 'snapshot', keptMemory: expect.any(String) },
])('it restarts a paused VM whose agent stops answering under $action', async (row) => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}dog-${row.action}`;

  await ctx.startWatchdog(row.action);

  const held = await ctx.createHeldImp(name);
  const proof = await startMemoryProof(name);
  const imp = await requireImp(name);

  await runInContainer([
    'curl',
    '-fsS',
    '--unix-socket',
    `/var/lib/imp/imps/${imp.id}/run/api.sock`,
    '-X',
    'PATCH',
    'http://localhost/vm',
    '-d',
    '{"state":"Paused"}',
  ]);

  await held.waitForColdBoot();

  await runInImp(name, 'true');

  const isKept = await checkMemoryKept(proof);
  const shown = await ctx.client.imps.get({ name });
  const devices = await readLoopDevices();
  const vms = await listContainerVms();
  const rows = await listImps();

  expect(devices.length).toBeLessThanOrEqual(1);
  expect(collectStrayVms(rows, vms)).toStrictEqual([]);

  // the VM that hung is gone, and only the new one runs
  expect(vms.get(imp.id)).toHaveLength(1);

  expect({ isKept, keptMemory: shown.keptMemory }).toStrictEqual({
    isKept: false,
    keptMemory: row.keptMemory,
  });
});

test('it restarts a guest whose agent was stopped', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}dog-agent`;

  await ctx.startWatchdog('restart');

  const held = await ctx.createHeldImp(name);
  const proof = await startMemoryProof(name);

  // The agent is PID 1, which no signal from its own guest can stop, so a frozen cgroup holds it.
  await runImp(
    'exec',
    '--agent',
    name,
    '--',
    'sh',
    '-c',
    'mkdir /sys/fs/cgroup/held && echo 1 > /sys/fs/cgroup/held/cgroup.procs',
  );

  // the agent never says that this command ended
  const freezing = await startImp([
    'exec',
    '--agent',
    name,
    '--',
    'sh',
    '-c',
    'echo 1 > /sys/fs/cgroup/held/cgroup.freeze',
  ]);

  ctx.stack.defer(async () => {
    freezing.kill();

    await freezing.exited;
  });

  await held.waitForColdBoot();

  await runInImp(name, 'true');

  const isKept = await checkMemoryKept(proof);

  expect(isKept).toBeFalse();
});
