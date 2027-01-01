import { expect, onTestFinished, test } from 'bun:test';
import { buildImpPaths } from '@impz/daemon/test-utils';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { checkFirecrackerRunning, runDevScript, runInContainer } from '@impz/e2e-harness/instance';
import { buildImpDiskPath } from '@impz/e2e-harness/parse-df-size-kib';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  readImp,
  readInfo,
  requireImp,
  runImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();
  const info = await readInfo();
  const snapshot = await client.events.snapshot();

  const cursor = snapshot.position;

  const readRemovals = async (id: string) => {
    const page = await client.events.list({
      after: cursor.after,
      logID: cursor.logID,
      limit: 500,
    });

    return page.events.filter((event) => event.ev === 'ImpRemoved' && event.imp.id === id);
  };

  return {
    stack,
    client,
    backend: info.storage.backend,
    prefix: getSuitePrefix('restart'),
    readRemovals,
  };
}

test('it finishes a parked disk removal on restart without another request', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}removal`;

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

  await runImp('stop', name, '--human');

  const imp = await requireImp(name);

  const disk = buildImpDiskPath(ctx.backend, imp.id);
  const directory = buildImpPaths('/var/lib/imp', imp.id).directory;

  // A bind mount makes unlink fail with EBUSY. Only the container reboot releases it,
  // so a periodic retry cannot finish the removal before startup recovery runs.
  const mounted = await runInContainer(['mount', '--bind', disk, disk]);

  expect(mounted.exitCode, mounted.stderr).toBe(0);

  try {
    const refused = await ctx.client.imps.remove({ name, waitSeconds: 25 });

    expect(refused).toMatchObject({ state: 'parked', error: { code: 'PARKED' } });

    const operations = await ctx.client.operations.list({});

    const removal = operations.find((work) => work.impID === imp.id && work.kind === 'imp.remove');

    expect(removal).toMatchObject({ state: 'parked', currentStep: 'disk' });

    const parked = await requireImp(name);
    const premature = await ctx.readRemovals(imp.id);

    expect(parked.id).toBe(imp.id);
    expect(premature).toHaveLength(0);
  } finally {
    await runDevScript('reboot');
  }

  await waitFor('the recovered removal to delete the imp', async () => {
    const remaining = await readImp(name);

    expect(remaining).toBeUndefined();
  });

  const mounts = await runInContainer(['cat', '/proc/self/mountinfo']);
  const gone = await runInContainer(['test', '!', '-e', directory]);
  const running = await checkFirecrackerRunning(imp.id);
  const removed = await ctx.readRemovals(imp.id);

  expect(mounts.exitCode, mounts.stderr).toBe(0);
  expect(mounts.stdout).not.toContain(` ${disk} `);
  expect(gone.exitCode, gone.stderr).toBe(0);
  expect(running).toBeFalse();
  expect(removed).toHaveLength(1);
});
