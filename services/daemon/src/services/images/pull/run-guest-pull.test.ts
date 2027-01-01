import { expect, test } from 'bun:test';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import type { EngineRun } from '../types';
import { runGuestPull } from './run-guest-pull';

test('it pulls again after a copy failure on a later stderr line, warns once, and gives the pull that succeeded', async () => {
  const lines = captureImpdLogs();

  const answers = [
    {
      exitCode: 1,
      stdout: '',
      stderr: '1.37: Pulling from library/busybox\nfailed to copy: unexpected EOF\n',
    },
    { exitCode: 0, stdout: 'busybox:1.37\n', stderr: '' },
  ];

  const run: EngineRun = () =>
    Promise.resolve(answers.shift() ?? { exitCode: 9, stdout: '', stderr: '' });

  const pulled = await runGuestPull(
    run,
    ['docker', 'pull', '--quiet', 'busybox:1.37'],
    new AbortController().signal,
  );

  expect({ pulled, lines }).toStrictEqual({
    pulled: { exitCode: 0, stdout: 'busybox:1.37\n', stderr: '' },
    lines: [
      String.raw`WARNING impd.image the docker pull --quiet busybox:1.37 in the builder failed to copy a blob, pulling again (attempt 2 of 3): 1.37: Pulling from library/busybox\nfailed to copy: unexpected EOF`,
    ],
  });
});

test('it passes the caller’s signal to a retry, and pulls no more once it aborts during that retry', async () => {
  const controller = new AbortController();

  const signals: AbortSignal[] = [];

  const run: EngineRun = (_argv, signal) => {
    signals.push(signal);

    if (signals.length === 2) {
      controller.abort();
    }

    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderr: 'failed to copy: context canceled\n',
    });
  };

  const pulled = await runGuestPull(run, ['docker', 'pull', 'a:1'], controller.signal);

  expect({ pulled, signals }).toStrictEqual({
    pulled: { exitCode: 1, stdout: '', stderr: 'failed to copy: context canceled\n' },
    signals: [controller.signal, controller.signal],
  });
});

test.each([
  ['a ref that does not resolve', 'Error response from daemon: manifest unknown\n'],
  [
    'a denial whose text names a copy on its next line',
    'Error response from daemon: denied: the registry refused the pull\nfailed to copy: repository is unavailable\n',
  ],
])('it pulls once for %s', async (_case, stderr) => {
  const runs: string[] = [];

  const run: EngineRun = (argv) => {
    runs.push(argv.join(' '));

    return Promise.resolve({ exitCode: 1, stdout: '', stderr });
  };

  const pulled = await runGuestPull(run, ['docker', 'pull', 'a:1'], new AbortController().signal);

  expect({ pulled, runs }).toStrictEqual({
    pulled: { exitCode: 1, stdout: '', stderr },
    runs: ['docker pull a:1'],
  });
});
