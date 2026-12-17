import { expect, onTestFinished, test } from 'bun:test';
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
  const result = await runCommand(['sh', '-c', 'sleep 30 & echo "$!"']);

  const leftPID = Number(result.stdout.trim());

  onTestFinished(() => {
    process.kill(leftPID);
  });

  expect(result).toStrictEqual({
    exitCode: 0,
    stdout: expect.stringMatching(/^\d+\n$/v),
    stderr: '',
  });
});

test('it stops a command when the signal aborts', () => {
  const controller = new AbortController();

  const result = runCommand(['sleep', '10'], { signal: controller.signal });

  controller.abort();

  expect(result).resolves.toStrictEqual({ exitCode: 143, stdout: '', stderr: '' });
});
