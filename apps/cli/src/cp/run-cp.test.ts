import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXEC_STDIN_WINDOW_BYTES } from '@impz/api';
import { TEST_TOKEN, startTestImpd } from '@impz/testing';
import type { TestExec, TestExecHandler } from '@impz/testing';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { $ } from 'bun';
import { makeStubTarTool } from '../test-utils/make-stub-tar-tool';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'run-cp-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  // the folder that stands for the imp's disk
  const guest = join(directory, 'guest');
  const local = join(directory, 'local');

  await mkdir(guest);
  await mkdir(local);

  const runs: TestExec[] = [];
  const tool: { exec: TestExecHandler } = { exec: makeStubTarTool(guest) };

  const impd = await startTestImpd({
    guest: {
      exec: (run) => {
        runs.push(run);

        return tool.exec(run);
      },
    },
  });

  onTestFinished(() => impd.stop());

  await impd.seedImage('ubuntu');

  await createReadyImp(impd.client, { name: 'box', image: 'ubuntu' });

  return { impd, guest, local, runs, tool, env: { IMP_URL: impd.url, IMP_TOKEN: TEST_TOKEN } };
}

test('it copies a directory into an imp as root, with its modes, its symlink and a file larger than the stdin window', async () => {
  const ctx = await setupTest();

  const app = join(ctx.local, 'app');
  const big = randomBytes(4 * EXEC_STDIN_WINDOW_BYTES);

  await mkdir(join(app, 'bin'), { recursive: true, mode: 0o750 });
  await writeFile(join(app, 'bin', 'run'), 'run', { mode: 0o755 });
  await writeFile(join(app, 'notes with spaces.txt'), 'hello', { mode: 0o600 });
  await symlink('bin/run', join(app, 'link'));
  await writeFile(join(app, 'big.bin'), big);
  await mkdir(join(ctx.guest, 'srv'));

  const result = await runCLIInProcess({ args: ['cp', app, 'box:/srv'], env: ctx.env });

  const copy = join(ctx.guest, 'srv', 'app');

  const bin = await lstat(join(copy, 'bin'));
  const run = await lstat(join(copy, 'bin', 'run'));
  const notes = await lstat(join(copy, 'notes with spaces.txt'));
  const link = await readlink(join(copy, 'link'));
  const received = await readFile(join(copy, 'big.bin'));

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });
  expect(ctx.runs.map((exec) => exec.user)).toStrictEqual(['root']);

  expect({
    bin: bin.mode & 0o777,
    run: run.mode & 0o777,
    notes: notes.mode & 0o777,
    link,
    isBigWhole: received.equals(big),
  }).toStrictEqual({ bin: 0o750, run: 0o755, notes: 0o600, link: 'bin/run', isBigWhole: true });
});

test('it copies a directory out of an imp whole, with its modes and its symlink', async () => {
  const ctx = await setupTest();

  const app = join(ctx.guest, 'srv', 'app');
  const big = randomBytes(4 * EXEC_STDIN_WINDOW_BYTES);

  await mkdir(join(app, 'bin'), { recursive: true });
  await mkdir(join(app, 'private'), { mode: 0o750 });
  await writeFile(join(app, 'bin', 'run'), 'run', { mode: 0o755 });
  await writeFile(join(app, 'notes with spaces.txt'), 'hello', { mode: 0o600 });
  await symlink('bin/run', join(app, 'link'));
  await writeFile(join(app, 'big.bin'), big);

  const result = await runCLIInProcess({ args: ['cp', 'box:/srv/app', ctx.local], env: ctx.env });

  const copy = join(ctx.local, 'app');

  const directory = await lstat(join(copy, 'private'));
  const run = await lstat(join(copy, 'bin', 'run'));
  const notes = await lstat(join(copy, 'notes with spaces.txt'));
  const link = await readlink(join(copy, 'link'));
  const received = await readFile(join(copy, 'big.bin'));

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect({
    directory: directory.mode & 0o777,
    run: run.mode & 0o777,
    notes: notes.mode & 0o777,
    link,
    isBigWhole: received.equals(big),
  }).toStrictEqual({
    directory: 0o750,
    run: 0o755,
    notes: 0o600,
    link: 'bin/run',
    isBigWhole: true,
  });
});

test('it passes the owner that --owner names and a relative path unchanged to the imp', async () => {
  const ctx = await setupTest();

  const notes = join(ctx.local, 'notes');

  await writeFile(notes, 'hello');
  await mkdir(join(ctx.guest, 'work'));

  const result = await runCLIInProcess({
    args: ['cp', '--owner', 'root', notes, 'box:work'],
    env: ctx.env,
  });

  expect(result).toStrictEqual({ stdout: '', stderr: '', code: 0 });

  expect(ctx.runs.map((exec) => exec.argv)).toStrictEqual([
    ['/run/imp/sys/imp-agent', 'tar', 'extract', '--owner', 'root', 'work'],
  ]);
});

test('it exits 1 with the imp’s own reason when the imp refuses a file of the copy', async () => {
  const ctx = await setupTest();

  const trap = join(ctx.local, 'trap');

  await mkdir(trap);
  await writeFile(join(trap, 'planted'), 'x');

  ctx.tool.exec = async (run) => {
    await new Response(run.stdin).bytes();

    run.stderr.write('imp-agent tar: trap/planted: trap/: under a symlink\n');

    return { code: 1 };
  };

  const result = await runCLIInProcess({ args: ['cp', trap, 'box:/home/dev'], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'imp-agent tar: trap/planted: trap/: under a symlink\n{"error":{"kind":"refused","code":"COPY_FAILED","message":"the copy into box failed"}}\n',
    code: 1,
  });
});

test('it exits 1 with the imp’s own reason, and no complaint of an empty archive, when the path is not in the imp', async () => {
  const ctx = await setupTest();

  ctx.tool.exec = (run) => {
    run.stderr.write('imp-agent tar: lstat /no/such: no such file or directory\n');

    return { code: 1 };
  };

  const result = await runCLIInProcess({ args: ['cp', 'box:/no/such', ctx.local], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      'imp-agent tar: lstat /no/such: no such file or directory\n{"error":{"kind":"refused","code":"COPY_FAILED","message":"the copy out of box failed"}}\n',
    code: 1,
  });
});

test('it exits 1 and says so when the imp’s agent predates the copy', async () => {
  const ctx = await setupTest();

  const notes = join(ctx.local, 'notes');

  await writeFile(notes, 'hello');

  ctx.impd.refuseExec({ code: 'AGENT_OUTDATED', message: 'the agent of box has no imp cp yet' });

  const result = await runCLIInProcess({ args: ['cp', notes, 'box:/tmp'], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.toInclude('AGENT_OUTDATED: the agent of box has no imp cp yet'),
    code: 1,
  });
});

test('it names a pipe that it leaves out of a copy into an imp', async () => {
  const ctx = await setupTest();

  const app = join(ctx.local, 'app');

  await mkdir(app);
  await $`mkfifo ${join(app, 'pipe')}`;
  await mkdir(join(ctx.guest, 'srv'));

  const result = await runCLIInProcess({ args: ['cp', app, 'box:/srv'], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: `impz: ${join(app, 'pipe')}: not a file, directory or symlink; left out\n`,
    code: 0,
  });
});

test('it names a pipe that it skips in a copy out of an imp', async () => {
  const ctx = await setupTest();

  const app = join(ctx.guest, 'srv', 'app');

  await mkdir(app, { recursive: true });
  await $`mkfifo ${join(app, 'pipe')}`;

  const result = await runCLIInProcess({ args: ['cp', 'box:/srv/app', ctx.local], env: ctx.env });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: app/pipe: not a file, directory or link; skipped\n',
    code: 0,
  });
});

test('it refuses --owner on a copy out of an imp', async () => {
  const ctx = await setupTest();

  const result = await runCLIInProcess({
    args: ['cp', '--owner', 'root', 'box:/srv/app', ctx.local],
    env: ctx.env,
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr:
      '{"error":{"kind":"usage","message":"--owner sets the owner in the imp: it goes with a copy into the imp"}}\n',
    code: 2,
  });
});
