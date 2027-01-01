import { expect, test } from 'bun:test';
import type { EngineRun } from '../types';
import { runGuestPull } from './run-guest-pull';

test('it pulls once when a pull that failed to copy a blob was aborted', async () => {
  const controller = new AbortController();

  const runs: string[] = [];

  const run: EngineRun = (argv) => {
    runs.push(argv.join(' '));
    controller.abort();

    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'failed to copy: context canceled\n',
    });
  };

  const pulled = await runGuestPull(run, ['docker', 'pull', 'a:1'], controller.signal);

  expect({ pulled, runs }).toStrictEqual({
    pulled: { exitCode: 1, stdout: '', stderr: 'failed to copy: context canceled\n' },
    runs: ['docker pull a:1'],
  });
});

test('it pulls once when a pull fails before any copy starts', async () => {
  const runs: string[] = [];

  const run: EngineRun = (argv) => {
    runs.push(argv.join(' '));

    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'Error response from daemon: manifest unknown\n',
    });
  };

  const pulled = await runGuestPull(run, ['docker', 'pull', 'a:1'], new AbortController().signal);

  expect({ pulled, runs }).toStrictEqual({
    pulled: {
      exitCode: 1,
      stdout: '',
      stderr: 'Error response from daemon: manifest unknown\n',
    },
    runs: ['docker pull a:1'],
  });
});
