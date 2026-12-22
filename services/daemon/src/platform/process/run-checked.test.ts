import { expect, test } from 'bun:test';
import { runCommand } from '@impz/process-bun';
import { runChecked } from './run-checked';

test('#runChecked returns the stdout of a command that exits 0', async () => {
  const stdout = await runChecked(['bash', '-c', 'echo fine'], {}, runCommand);

  expect(stdout).toBe('fine\n');
});

test('#runChecked throws the exit error of a command that fails', async () => {
  await expect(
    runChecked(['bash', '-c', 'echo broke >&2; exit 2'], {}, runCommand),
  ).rejects.toThrowWithMessage(Error, 'bash -c echo broke >&2; exit 2 exited 2: broke');
});

test('#runChecked runs the command through the runner it is passed', async () => {
  const stdout = await runChecked(['zfs', 'list'], {}, () =>
    Promise.resolve({ exitCode: 0, stdout: 'stub', stderr: '' }),
  );

  expect(stdout).toBe('stub');
});
