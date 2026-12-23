import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { findAsleepLine } from '@impz/e2e-harness/find-asleep-line';
import { checkFirecrackerRunning, readImpdLogSince } from '@impz/e2e-harness/instance';
import { checkMemoryProof, startMemoryProof } from '@impz/e2e-harness/memory-proof';
import {
  readOkBody,
  sendImpPortRequest,
  sendProxyRequest,
} from '@impz/e2e-harness/read-through-proxy';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  assertState,
  createInstanceClient,
  readInfo,
  readState,
  requireImp,
  runImp,
  runInImp,
  runShellInImp,
  startImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitAwakePastIdle } from '@impz/e2e-harness/wait-awake-past-idle';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';
import { waitUntilElapsed } from '@impz/e2e-harness/wait-until-elapsed';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import invariant from 'tiny-invariant';

// One stack for every release, so an exec stops before its imp goes.
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('sleep'), stack, client };
}

test('it sleeps an idle imp by itself, wakes it intact on a request, and keeps it awake only while something is active', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}mem`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const proof = await startMemoryProof(name);
  const row = await requireImp(name);
  const firecrackerUp = await checkFirecrackerRunning(row.id);

  expect(firecrackerUp).toBeTrue();

  await waitFor(`a RAM reading of ${name}`, async () => {
    const sampled = await requireImp(name);

    if ((sampled.ramMib ?? 0) <= 0) {
      throw new Error(`${name} has no RAM reading yet`);
    }
  });

  const before = await readInfo();

  const idleFrom = Date.now();

  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'), {
    timeoutMs: (config.idleTimeoutS * 3 + 60) * 1000,
  });

  writeMetric('idleToSleepMs', Date.now() - idleFrom);

  await waitFor(`Firecracker for ${name} to exit`, async () => {
    const running = await checkFirecrackerRunning(row.id);

    if (running) {
      throw new Error('Firecracker still runs');
    }
  });

  const after = await readInfo();

  writeMetric('sleepFreedMib', before.ramUsedMib - after.ramUsedMib);

  expect(after.ramUsedMib).toBeLessThan(before.ramUsedMib);
  expect(after.awakeCount).toBeLessThan(before.awakeCount);

  const requested = Date.now();

  const response = await sendProxyRequest(name);
  const body = await response.text();

  writeMetric('wakeOnHttpMs', Date.now() - requested);

  const wokenByRequest = await readState(name);

  expect(response.status).toBe(200);
  expect(body.trim()).toBe(proof.token);
  expect(Number(response.headers.get('x-imp-wake-ms'))).toBeGreaterThan(0);
  expect(wokenByRequest).toBe('running');

  await checkMemoryProof(proof);

  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'), {
    timeoutMs: (config.idleTimeoutS + 15) * 1000,
  });

  const exec = await startImp(['exec', name, '--', 'sleep', '3600']);

  ctx.stack.defer(async () => {
    exec.kill();

    await exec.exited;
  });

  const execFrom = Date.now();

  await waitAwakePastIdle(name, execFrom);

  exec.kill();

  await exec.exited;

  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'), {
    timeoutMs: (config.idleTimeoutS + 15) * 1000,
  });

  await runImp('hold', name, '1m', '--human');

  const heldFrom = Date.now();

  await waitAwakePastIdle(name, heldFrom);
  await runImp('hold', name, '0', '--human');

  await waitFor(`${name} to sleep`, () => assertState(name, 'sleeping'), {
    timeoutMs: (config.idleTimeoutS + 15) * 1000,
  });

  await checkMemoryProof(proof);
  await runImp('sleep', name, '--human');

  const slept = await readState(name);

  // The time asleep is the contract: a guest clock that froze while asleep
  // would be this far behind after the wake.
  await waitUntilElapsed(5000);
  await runImp('wake', name, '--human');

  const woken = await readState(name);

  await checkMemoryProof(proof);

  const guestS = await runInImp(name, 'date', '+%s');

  expect(slept).toBe('sleeping');
  expect(woken).toBe('running');
  expect(Math.abs(Number(guestS) - Date.now() / 1000)).toBeLessThan(3);

  await runImp('sleep', name, '--human');

  const byPort = await readOkBody(sendImpPortRequest(row.slot));
  const wokenByPort = await readState(name);

  expect(byPort).toBe(proof.token);
  expect(wokenByPort).toBe('running');
});

test('it keeps what a woken imp wrote through its next sleeps, which write only the pages it dirtied', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}diff`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);

  const proof = await startMemoryProof(name);

  await runImp('sleep', name, '--human');
  await runImp('wake', name, '--human');

  const written = await runShellInImp(
    name,
    'mkdir -p /run/dirty && mount -t tmpfs -o size=16m tmpfs /run/dirty && ' +
      'head -c 8388608 /dev/urandom > /run/dirty/blob && sha256sum /run/dirty/blob',
  );

  const secondFrom = new Date();

  await runImp('sleep', name, '--human');

  const secondLog = await readImpdLogSince(secondFrom);

  const second = findAsleepLine(secondLog, name);

  await runImp('wake', name, '--human');

  const afterSecond = await runShellInImp(name, 'sha256sum /run/dirty/blob');

  await checkMemoryProof(proof);
  await runShellInImp(name, 'echo again > /run/dirty/note');

  const thirdFrom = new Date();

  await runImp('sleep', name, '--human');

  const thirdLog = await readImpdLogSince(thirdFrom);

  const third = findAsleepLine(thirdLog, name);

  await runImp('wake', name, '--human');

  const afterThird = await runShellInImp(name, 'sha256sum /run/dirty/blob && cat /run/dirty/note');

  await checkMemoryProof(proof);

  invariant(second);
  invariant(third);
  writeMetric('diffSleepMs', second.durationMs);

  expect(second.steps).toContainKey('copyBase');
  expect(third.steps).toContainKey('copyBase');
  expect(afterSecond).toBe(written);
  expect(afterThird).toBe(`${written}\nagain`);
});

test('it gives memory the guest frees back to the host', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}free`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-bare'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const baseline = await waitFor('a RAM reading', async () => {
    const sampled = await requireImp(name);

    if ((sampled.ramMib ?? 0) <= 0) {
      throw new Error(`${name} has no RAM reading yet`);
    }

    return sampled.ramMib ?? 0;
  });

  await runShellInImp(
    name,
    'mkdir -p /run/fill && mount -t tmpfs -o size=320m tmpfs /run/fill && ' +
      'dd if=/dev/urandom of=/run/fill/blob bs=1M count=300 2>/dev/null',
  );

  const grown = await waitFor(`${name} RAM to grow`, async () => {
    const sampled = await requireImp(name);

    const ram = sampled.ramMib ?? 0;

    if (ram <= baseline + 250) {
      throw new Error(`${name} uses ${String(ram)} MiB`);
    }

    return ram;
  });

  await runShellInImp(name, 'rm /run/fill/blob && umount /run/fill');

  // Free page reporting hands the pages back within seconds.
  const shrunk = await waitFor(`${name} RAM to shrink`, async () => {
    const sampled = await requireImp(name);

    const ram = sampled.ramMib ?? 0;

    if (ram >= baseline + 100) {
      throw new Error(`${name} uses ${String(ram)} MiB`);
    }

    return ram;
  });

  expect(grown).toBeGreaterThan(baseline + 250);
  expect(shrunk).toBeLessThan(baseline + 100);
});

test('it loses what only memory held on a cold boot', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}cold`;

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
  await startMemoryProof(name);
  await runImp('stop', name, '--human');
  await runImp('start', name, '--human');

  const token = await runShellInImp(name, 'cat /run/proof/index.html 2>/dev/null || echo none');

  expect(token).toBe('none');
});
