import { expect, onTestFinished, test } from 'bun:test';
import { runBackup, runLocalRestic } from '@impz/e2e-harness/backup-drill';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { runInContainer } from '@impz/e2e-harness/instance';
import { readKeptCopyPath } from '@impz/e2e-harness/read-kept-copy-path';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient, readState, requireImp, runImp } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec, writeGuestFile } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('backups-asleep'), stack, client };
}

test('it reads nothing of a sleeping imp the second time', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}nap`;

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await writeGuestFile(name, '/asleep', 'yes');
  await runImp('sleep', name, '--human');

  const imp = await requireImp(name);
  const first = await runBackup();

  // The copy that the next run finds differs from the first upload in one byte, and in nothing that
  // restic looks at before it reads a file. A run that reads it uploads that byte.
  const kept = await readKeptCopyPath(imp.id);

  const marked = await runInContainer([
    'sh',
    '-ec',
    `written=$(stat -c %y "$1")
      printf X | dd of="$1" bs=1 seek=1048576 conv=notrunc
      touch -d "$written" "$1"`,
    'sh',
    kept,
  ]);

  const second = await runBackup();
  const keptAfter = await readKeptCopyPath(imp.id);
  const mark = await runInContainer(['dd', `if=${kept}`, 'bs=1', 'skip=1048576', 'count=1']);
  const listing = await runLocalRestic('ls', '--quiet', second.snapshotID);
  const difference = await runLocalRestic('diff', first.snapshotID, second.snapshotID);
  const state = await readState(name);

  const changed = difference.split('\n').filter((line) => /^[+\-MTU?]+ +\//v.test(line));

  expect(marked.exitCode, marked.stderr).toBe(0);
  expect([first.imps, second.imps]).toStrictEqual([[name], [name]]);
  expect(listing).toInclude(`/imps/${imp.id}/disk/rootfs.ext4\n`);

  // the second run uploaded the marked copy, and not a new one of the disk
  expect([keptAfter, mark.stdout]).toStrictEqual([kept, 'X']);
  expect(changed).toStrictEqual([expect.toEndWith('/manifest.json')]);
  expect(state).toBe('sleeping');
});
