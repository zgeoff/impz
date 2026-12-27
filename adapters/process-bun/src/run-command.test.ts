import { expect, onTestFinished, test } from 'bun:test';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './run-command';

test('it captures the exit code, stdout and stderr of a command', async () => {
  const result = await runCommand(['bash', '-c', 'echo out; echo err >&2; exit 3']);

  expect(result).toStrictEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
});

test('it writes the stdin option to the command', async () => {
  const result = await runCommand(['cat'], { stdin: 'piped' });

  expect(result).toStrictEqual({ exitCode: 0, stdout: 'piped', stderr: '' });
});

test('it runs the command with only the env it is given', async () => {
  const result = await runCommand(['sh', '-c', 'echo "$ONLY_VAR:$(printenv HOME || echo unset)"'], {
    env: { ONLY_VAR: 'set', PATH: process.env['PATH'] ?? '' },
  });

  expect(result).toStrictEqual({ exitCode: 0, stdout: 'set:unset\n', stderr: '' });
});

test('it returns what a command wrote once it exits, though a child it left holds its stdout open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'run-command-'));

  const pidPath = join(directory, 'left.pid');

  onTestFinished(async () => {
    const pidText = await readFile(pidPath, 'utf8').catch(() => '');

    const leftPID = Number(pidText);

    await rm(directory, { recursive: true, force: true });

    if (leftPID > 0) {
      process.kill(leftPID);
    }
  });

  const result = runCommand(['sh', '-c', 'sleep 30 & echo "$!" > "$1"; echo wrote', 'sh', pidPath]);

  await expect(result).resolves.toStrictEqual({ exitCode: 0, stdout: 'wrote\n', stderr: '' });
});

test('it stops a command when the signal aborts', async () => {
  const controller = new AbortController();

  const result = runCommand(['sleep', '10'], { signal: controller.signal });

  controller.abort();

  await expect(result).resolves.toStrictEqual({ exitCode: 143, stdout: '', stderr: '' });
});

test('it reaps a command that ignored termination before returning from abort', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'run-command-'));

  const changes = watch(directory);

  const controller = new AbortController();

  const pidPath = join(directory, 'started');

  onTestFinished(async () => {
    changes.close();

    await rm(directory, { force: true, recursive: true });
  });

  const ready = once(changes, 'change');

  const command = runCommand(
    ['sh', '-c', 'trap "" TERM; echo "$$" > "$1"; exec sleep 3', 'sh', pidPath],
    { signal: controller.signal },
  );

  await ready;

  controller.abort();

  await expect(command).resolves.toMatchObject({ exitCode: 137 });
});
