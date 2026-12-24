import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateEnv } from '@zgeoff/testing';
import { runCli, startCli } from './start-cli';

test('#runCli returns the output and exit code of a usage error', async () => {
  const result = await runCli({
    args: ['system', 'gc', '--secret-files', '--human'],
    env: { IMP_URL: 'http://127.0.0.1:1' },
  });

  expect(result).toStrictEqual({
    stdout: '',
    stderr: 'impz: --secret-files goes with --orphans\n',
    code: 2,
  });
});

test('#runCli pipes stdin into the CLI', async () => {
  const home = await mkdtemp(join(tmpdir(), 'start-cli-'));

  onTestFinished(() => rm(home, { recursive: true, force: true }));

  const result = await runCli({
    args: ['login', 'http://127.0.0.1:1', '--name', 'home', '--human'],
    env: { HOME: home, XDG_CONFIG_HOME: home },
    stdin: 'a-token\n',
  });

  const received: unknown = result;

  expect(received).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(/^impz: cannot check the token with http:\/\/127\.0\.0\.1:1: /u),
    code: 3,
  });
});

test('#runCli closes an empty stdin', async () => {
  const home = await mkdtemp(join(tmpdir(), 'start-cli-'));

  onTestFinished(() => rm(home, { recursive: true, force: true }));

  const result = await runCli({
    args: ['login', 'http://127.0.0.1:1', '--name', 'home', '--human'],
    env: { HOME: home, XDG_CONFIG_HOME: home },
    stdin: '',
  });

  expect(result.stderr).toBe('impz: no token given; nothing saved\n');
});

test('#runCli keeps the test run’s variables from the CLI', async () => {
  const home = await mkdtemp(join(tmpdir(), 'start-cli-'));

  onTestFinished(() => rm(home, { recursive: true, force: true }));

  // IMP_HOST wins over IMP_URL, so a leaked one names a host no config saves
  updateEnv('IMP_HOST', 'work');

  const result = await runCli({
    args: ['list', '--human'],
    env: { HOME: home, XDG_CONFIG_HOME: home, IMP_URL: 'http://127.0.0.1:1' },
  });

  // an older Bun leaves the error's code out of a fetch error's message
  expect(result).toStrictEqual({
    stdout: '',
    stderr: expect.stringMatching(
      /^impz: (?:ECONNREFUSED: )?Unable to connect\. Is the computer able to access the url\?\n$/v,
    ),
    code: 3,
  });
});

test('#startCli hands the running process to the caller', async () => {
  const child = startCli({ args: ['--version'] });

  onTestFinished(() => {
    child.kill();
  });

  const code = await child.exited;

  expect(code).toBe(0);
});
