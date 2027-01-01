import { expect, mock, test } from 'bun:test';
import { runChecked } from './run-checked';
import type { CommandRunner } from './types';

test('#runChecked returns the stdout of a command that exits 0', async () => {
  const run = mock<CommandRunner>(() =>
    Promise.resolve({ exitCode: 0, stdout: 'fine\n', stderr: '' }),
  );

  const stdout = await runChecked(['zfs', 'list'], { stdin: 'input' }, run);

  expect({ stdout, calls: run.mock.calls }).toStrictEqual({
    stdout: 'fine\n',
    calls: [[['zfs', 'list'], { stdin: 'input' }]],
  });
});

test('#runChecked throws the exit error of a command that fails', async () => {
  await expect(
    runChecked(['zfs', 'destroy', 'pool/a'], {}, () =>
      Promise.resolve({ exitCode: 2, stdout: '', stderr: 'busy\n' }),
    ),
  ).rejects.toThrowWithMessage(Error, 'zfs destroy pool/a exited 2: busy');
});
