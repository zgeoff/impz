import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { runInContainer } from '@impz/e2e-harness/instance';
import { buildImpDiskPath, parseDfSizeKib } from '@impz/e2e-harness/parse-df-size-kib';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  readInfo,
  requireImp,
  runImp,
  runInImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { holdImp, waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('disks'), stack, client };
}

test('it grows a disk past its image at the first boot, at once while running, on a wake or the next boot, never shrinks it, and fsck finds it clean', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}grow`;

  const info = await readInfo();

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '512',
    '--disk',
    '100g',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  const row = await requireImp(name);

  const disk = buildImpDiskPath(info.storage.backend, row.id);

  // ext4 keeps a few percent of each size for its own metadata.
  const firstBoot = await runInImp(name, 'df', '-k', '/');

  expect(parseDfSizeKib(firstBoot)).toBeGreaterThan(97 * 1024 * 1024);

  await runImp('stop', name, '--human');

  const afterFirstBoot = await runInContainer(['e2fsck', '-fn', disk]);

  expect(afterFirstBoot.exitCode, afterFirstBoot.stdout).toBe(0);

  await runImp('start', name, '--human');
  await holdImp(name);
  await runImp('update', name, '--disk', '110g', '--human');

  const whileRunning = await runInImp(name, 'df', '-k', '/');

  expect(parseDfSizeKib(whileRunning)).toBeGreaterThan(107 * 1024 * 1024);

  await runImp('hold', name, '0', '--human');
  await runImp('sleep', name, '--human');
  await runImp('update', name, '--disk', '120g', '--human');
  await runImp('wake', name, '--human');
  await holdImp(name);

  const afterWake = await runInImp(name, 'df', '-k', '/');

  expect(parseDfSizeKib(afterWake)).toBeGreaterThan(117 * 1024 * 1024);

  await runImp('stop', name, '--human');
  await runImp('update', name, '--disk', '130g', '--human');
  await runImp('start', name, '--human');
  await holdImp(name);

  const afterBoot = await runInImp(name, 'df', '-k', '/');

  expect(parseDfSizeKib(afterBoot)).toBeGreaterThan(127 * 1024 * 1024);

  const shrink = await tryImp(['update', name, '--disk', '64g', '--human']);

  expect(shrink).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr:
      'impz: BAD_REQUEST: a disk of 64.0 GiB is smaller than the disk now; a disk only grows (130 GiB)\n',
  });

  const countedBytes = await waitFor(
    `a usage count for ${name}`,
    async () => {
      const found = await requireImp(name);

      if (found.diskUsage === undefined) {
        throw new Error('no count yet');
      }

      return found.diskUsage.bytes;
    },
    { timeoutMs: 45_000 },
  );

  await runInImp(name, 'dd', 'if=/dev/urandom', 'of=/written', 'bs=1M', 'count=128');
  await runImp('stop', name, '--human');

  const afterGrows = await runInContainer(['e2fsck', '-fn', disk]);

  expect(afterGrows.exitCode, afterGrows.stdout).toBe(0);

  // The stop wrote the file out and asked for a usage pass that starts 10 s or
  // more after it, then measures the disk.
  const usage = await waitFor(
    `a usage count for ${name} that holds the written file`,
    async () => {
      const found = await requireImp(name);

      const counted = found.diskUsage;

      if (counted === undefined || counted.bytes < countedBytes + 100 * 1024 * 1024) {
        throw new Error(`last count: ${String(counted?.bytes ?? 'none')}`);
      }

      return counted;
    },
    { timeoutMs: 45_000 },
  );

  expect(usage.isUpperBound).toBeFalse();
});
