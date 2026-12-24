import { expect, onTestFinished, test } from 'bun:test';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readImpdLogSince } from '@impz/e2e-harness/instance';
import { HOST_B, readMoveHosts } from '@impz/e2e-harness/move-hosts';
import { registerMoveRemoval } from '@impz/e2e-harness/register-move-removal';
import {
  createInstanceClient,
  readImp,
  requireImp,
  runImp,
  runImpWith,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import { waitForExec, writeGuestFile } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const hosts = readMoveHosts({ tailnet: 'off' });

  const client = await createInstanceClient();
  const clientB = await createInstanceClient(hosts.hostB);

  return { prefix: getSuitePrefix('moves'), stack, hosts, client, clientB };
}

test('it moves a stopped imp cold with its disk and checkpoint, and boots it on the target', async () => {
  const ctx = await setupTest();

  const cold = `${ctx.prefix}cold`;

  await runImp(
    'create',
    cold,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--disk',
    '4g',
    '--human',
  );

  registerMoveRemoval(ctx.stack, config.keep, { source: ctx.client, target: ctx.clientB }, cold);

  await waitForExec(cold);
  await writeGuestFile(cold, '/root/moved', 'cold-ok');
  await runImp('checkpoints', 'create', cold, 'mv1', '--human');
  await runImp('stop', cold, '--human');

  const since = new Date();

  const out = await runImpWith({ env: ctx.hosts.cliEnv }, 'move', cold, HOST_B, '--human');
  const left = await readImp(cold);

  expect(out).toContain(`${cold}: moved to ${HOST_B}`);
  expect(left).toBeUndefined();

  // What B fetched, not what each host runs on: a source that dropped the
  // target's backend would send a disk between two ZFS hosts.
  const form = process.env['IMP_STORAGE_BACKEND'] === 'zfs' ? 'zfs-stream' : 'disk';

  const logB = await readImpdLogSince(since, ctx.hosts.hostB);

  expect(logB).toMatch(
    new RegExp(`INFO impd.move imp=${cold} fetching set move/\\S+ as ${form}`, 'v'),
  );

  const row = await requireImp(cold, ctx.hosts.hostB);
  const checkpoints = await runImpWith({ target: ctx.hosts.hostB }, 'checkpoints', 'list', cold);

  expect(row.state).toBe('stopped');
  expect(checkpoints).toContain('"mv1"');

  await runImpWith({ target: ctx.hosts.hostB }, 'start', cold, '--human');

  const content = await waitFor(`${cold} to boot on B`, () =>
    runImpWith({ target: ctx.hosts.hostB }, 'exec', cold, '--', 'cat', '/root/moved'),
  );

  expect(content).toBe('cold-ok\n');
});
