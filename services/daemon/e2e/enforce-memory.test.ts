import { expect, onTestFinished, test } from 'bun:test';
import { readBalloonStats } from '@impz/e2e-harness/balloon-stats';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { findAsleepLine } from '@impz/e2e-harness/find-asleep-line';
import { readImpdLogSince } from '@impz/e2e-harness/instance';
import {
  readMemAvailableMib,
  readMemTotalMib,
  readPluggedMib,
} from '@impz/e2e-harness/read-mem-total-mib';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, requireImp, runImp, runShellInImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('memory'), stack, client };
}

test('it grows an elastic guest under a gradual allocation, shrinks it once the memory is freed, and unplugs the spare before a sleep whose wake works', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}grow`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--max-memory',
    '1024',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const row = await requireImp(name);
  const totalBefore = await readMemTotalMib(name);

  // 600 MiB in tmpfs at 30 MiB a second: the controller's margin covers that
  // rate, and a faster burst can outrun it.
  const fillStarted = performance.now();

  // rate: at most 30 MiB a second, which impd's memory margin covers: a faster fill can outrun it
  const filled = await runShellInImp(
    name,
    'mkdir -p /mnt/fill && mount -t tmpfs -o size=900m tmpfs /mnt/fill && ' +
      'i=0; while [ $i -lt 20 ]; do dd if=/dev/zero of=/mnt/fill/$i bs=1M count=30 2>/dev/null || exit 1; i=$((i+1)); sleep 1; done; echo filled',
  );

  writeMetric('memory_fill_600_mib_ms', Math.round(performance.now() - fillStarted));

  const totalGrown = await readMemTotalMib(name);
  const pluggedGrown = await readPluggedMib(name);
  const listed = await runImp('list', '--human');

  expect(filled.trim()).toBe('filled');
  expect(totalGrown - totalBefore).toBeGreaterThanOrEqual(400);
  expect(pluggedGrown).toBeGreaterThanOrEqual(512);
  expect(listed).toMatch(new RegExp(`${name}.*\\d+/1024 MiB`, 'u'));

  await runShellInImp(name, 'rm -f /mnt/fill/*');

  // A shrink may leave plugged the guest's use (about 40 MiB) and a step past
  // its grow mark (424 MiB in all), less the base it sees (about 236 MiB).
  const shrinkStarted = performance.now();

  await waitFor(
    `${name} to unplug to its spare size`,
    async () => {
      const pluggedMib = await readPluggedMib(name);

      if (pluggedMib > 256) {
        throw new Error(`${String(pluggedMib)} MiB still plugged`);
      }
    },
    { timeoutMs: 30_000, intervalMs: 1000 },
  );

  writeMetric('memory_shrink_after_free_ms', Math.round(performance.now() - shrinkStarted));

  const totalShrunk = await readMemTotalMib(name);

  expect(totalShrunk).toBeLessThan(256 + 256);

  // 300 MiB at 30 MiB a second, and in use as it grows, so no shrink comes before the grow
  // (the suite sets impd's shrink delay to 10 s). It crosses the grow mark only near its end.
  const secondFillStarted = new Date();

  // rate: at most 30 MiB a second, which impd's memory margin covers: a faster fill can outrun it
  await runShellInImp(
    name,
    'i=0; while [ $i -lt 10 ]; do dd if=/dev/zero of=/mnt/fill/$i bs=1M count=30 2>/dev/null; i=$((i+1)); sleep 1; done',
  );

  const growStarted = performance.now();

  await waitFor(
    `${name} to grow under the second fill`,
    async () => {
      const pluggedMib = await readPluggedMib(name);

      if (pluggedMib < 256) {
        throw new Error(`${String(pluggedMib)} MiB plugged`);
      }
    },
    { timeoutMs: 30_000, intervalMs: 200 },
  );

  writeMetric('memory_grow_after_fill_ms', Math.round(performance.now() - growStarted));

  // Once the balloon statistics count what the guest holds, a tick that read
  // them from before the grow has run, so a second grow is one those older
  // statistics asked for.
  await waitFor(
    `the balloon statistics of ${name} to show the grow`,
    async () => {
      const stats = await readBalloonStats(row.id);
      const totalMib = await readMemTotalMib(name);

      if (Math.abs(stats.totalMib - totalMib) > 2) {
        throw new Error(
          `${String(stats.totalMib)} MiB in the statistics, the guest has ${String(totalMib)}`,
        );
      }
    },
    { timeoutMs: 10_000, intervalMs: 200 },
  );

  await runShellInImp(name, 'rm -f /mnt/fill/*');

  const pluggedBeforeSleep = await readPluggedMib(name);
  const availableInGuest = await readMemAvailableMib(name);

  // The sleep sizes its unplug from the balloon statistics, which lag the
  // guest; this much covers the guest's own churn.
  const statsLagMib = 64;

  await waitFor(
    `the balloon statistics of ${name} to show the freed memory`,
    async () => {
      const stats = await readBalloonStats(row.id);

      if (stats.availableMib < availableInGuest - statsLagMib) {
        throw new Error(
          `${String(stats.availableMib)} MiB available, the guest has ${String(availableInGuest)}`,
        );
      }
    },
    { timeoutMs: 10_000, intervalMs: 200 },
  );

  const secondFillLog = await readImpdLogSince(secondFillStarted);

  const grows = secondFillLog
    .split('\n')
    .filter((line) => line.includes(`imp=${name} memory low`) && line.includes('grew to'));

  expect(grows).toHaveLength(1);
  expect(pluggedBeforeSleep).toBeGreaterThanOrEqual(256);

  await runImp('hold', name, '0', '--human');

  const sleepStarted = new Date();

  await runImp('sleep', name, '--human');

  const sleepLog = await readImpdLogSince(sleepStarted);

  const slept = findAsleepLine(sleepLog, name);

  invariant(slept);
  writeMetric('memory_sleep_after_unplug_ms', slept.durationMs);

  // Statistics that lag count more in use than the guest holds, so the spare the sleep leaves
  // grows by the lag. The unplug itself must still reach the target those statistics gave.
  expect(slept.pluggedMib).toBeLessThan(pluggedBeforeSleep);
  expect(slept.pluggedMib).toBeLessThanOrEqual(256 + statsLagMib);
  expect(sleepLog).not.toContain(`imp=${name} shrink before the sleep stopped`);
  expect(sleepLog).not.toContain(`imp=${name} no shrink before the sleep`);

  const wakeStarted = new Date();

  const totalAfterWake = await readMemTotalMib(name);
  const wakeLog = await readImpdLogSince(wakeStarted);

  // the wake restores the spare the sleep left, lag included
  expect(totalAfterWake).toBeLessThan(256 + 256 + statsLagMib);

  // From the snapshot, not a cold boot that would pass the same checks.
  expect(wakeLog).toContain(`imp=${name} woke VM `);
  expect(wakeLog).not.toContain(`imp=${name} cold boot instead of a wake`);
});
