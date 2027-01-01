import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { buildImpdLog } from '../../../impd/build-impd-log';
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
    buildImpdLog('image'),
  );

  expect({ pulled, lines }).toStrictEqual({
    pulled: { exitCode: 0, stdout: 'busybox:1.37\n', stderr: '' },
    lines: [
      String.raw`WARNING impd.image the docker pull --quiet busybox:1.37 in the builder failed to copy a blob, pulling again (attempt 2 of 3): 1.37: Pulling from library/busybox\nfailed to copy: unexpected EOF`,
    ],
  });
});

test('it ends a running retry when the caller aborts, and pulls no more', async () => {
  const controller = new AbortController();

  const started: string[] = [];

  // the first pull fails to copy; the retry runs until the signal it was given aborts, as a
  // guest command that the abort kills
  const attempts = [
    () => Promise.resolve({ exitCode: 1, stdout: '', stderr: 'failed to copy: unexpected EOF\n' }),
    (signal: AbortSignal) =>
      new Promise<Awaited<ReturnType<EngineRun>>>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve({ exitCode: 1, stdout: '', stderr: 'failed to copy: context canceled\n' });
          },
          { once: true },
        );
      }),
  ];

  const run: EngineRun = (argv, signal) => {
    started.push(argv.join(' '));

    const attempt =
      attempts.shift() ?? (() => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }));

    return attempt(signal);
  };

  const pulling = runGuestPull(
    run,
    ['docker', 'pull', 'a:1'],
    controller.signal,
    buildImpdLog('image'),
  );

  await waitFor(() => {
    expect(started).toHaveLength(2);
  });

  controller.abort();

  expect({ pulled: await pulling, started }).toStrictEqual({
    pulled: { exitCode: 1, stdout: '', stderr: 'failed to copy: context canceled\n' },
    started: ['docker pull a:1', 'docker pull a:1'],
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

  const pulled = await runGuestPull(
    run,
    ['docker', 'pull', 'a:1'],
    new AbortController().signal,
    buildImpdLog('image'),
  );

  expect({ pulled, runs }).toStrictEqual({
    pulled: { exitCode: 1, stdout: '', stderr },
    runs: ['docker pull a:1'],
  });
});
