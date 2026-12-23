import { expect, onTestFinished, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { REPO_ROOT } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  runImp,
  runInImp,
  runShellInImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitForExec } from '@impz/e2e-harness/wait-for-exec';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  await mkdir(join(REPO_ROOT, '.cache', 'e2e'), { recursive: true });

  const local = await mkdtemp(join(REPO_ROOT, '.cache', 'e2e', 'cp-'));

  stack.defer(() => rm(local, { recursive: true, force: true }));

  return { prefix: getSuitePrefix('cp'), stack, client, local };
}

test('it copies a directory into a root-owned path as root with its modes, back out whole, and into the home as its user or as the --owner it names, and refuses a path that is not there', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}rt`;
  const app = join(ctx.local, 'app');

  // 48 MiB: big enough that the upload stops at the stdin window many times.
  const big = randomBytes(48 * 1_048_576);
  const bigHash = createHash('sha256').update(big).digest('hex');

  await mkdir(join(app, 'bin'), { recursive: true, mode: 0o750 });
  await writeFile(join(app, 'bin', 'run'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
  await writeFile(join(app, 'notes with spaces.txt'), 'hello', { mode: 0o600 });
  await symlink('bin/run', join(app, 'link'));
  await writeFile(join(app, 'big.bin'), big);

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-git'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await runImp('cp', app, `${name}:/srv`);

  const listed = await runInImp(
    name,
    'sudo',
    'sh',
    '-c',
    [
      'cd /srv/app',
      'stat -c "%n %U %a" . bin bin/run "notes with spaces.txt"',
      'readlink link',
      'sha256sum big.bin | cut -d" " -f1',
      './bin/run',
    ].join('\n'),
  );

  expect(listed).toBe(
    [
      '. root 750',
      'bin root 750',
      'bin/run root 755',
      'notes with spaces.txt root 600',
      'bin/run',
      bigHash,
      'ran',
    ].join('\n'),
  );

  const back = join(ctx.local, 'back');

  await mkdir(back);
  await runImp('cp', `${name}:/srv/app`, back);

  const backBig = await readFile(join(back, 'app', 'big.bin'));
  const notesStat = await lstat(join(back, 'app', 'notes with spaces.txt'));
  const binStat = await lstat(join(back, 'app', 'bin'));
  const link = await readlink(join(back, 'app', 'link'));

  expect(createHash('sha256').update(backBig).digest('hex')).toBe(bigHash);
  expect(notesStat.mode & 0o777).toBe(0o600);
  expect(binStat.mode & 0o777).toBe(0o750);
  expect(link).toBe('bin/run');

  await runImp('cp', join(app, 'notes with spaces.txt'), `${name}:/home/dev`);
  await runImp('cp', '--owner', 'root', join(app, 'bin'), `${name}:work`);

  const owners = await runShellInImp(
    name,
    'cd /home/dev && sudo stat -c "%n %U %G" "notes with spaces.txt" work work/run',
  );

  expect(owners).toBe('notes with spaces.txt dev dev\nwork root root\nwork/run root root');

  const missing = await tryImp(['cp', `${name}:/no/such`, back]);

  expect(missing).toStrictEqual({ exitCode: 1, stdout: '', stderr: expect.toInclude('/no/such') });
});
