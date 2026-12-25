import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-retry-rate-limited-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const stubs = join(directory, 'stubs');

  createStubBin(stubs, 'sleep');

  const readCalls = (name: string) =>
    readStubCalls(stubs)
      .filter((call) => call.name === name)
      .map((call) => call.argv.join(' '));

  return {
    stubsPath: stubs,
    runScript: (env: Record<string, string> = {}) => {
      const result = Bun.spawnSync(
        [join(import.meta.dir, 'retry-rate-limited.sh'), 'docker', 'buildx', 'build', '.'],
        { env: { PATH: `${stubs}:${process.env['PATH'] ?? ''}`, ...env } },
      );

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        runs: readCalls('docker').length,
        waits: readCalls('sleep'),
      };
    },
  };
}

test('it runs the command again after a 429 and passes its stdout through', () => {
  const ctx = setupTest();

  const refusal = {
    args: ['buildx', 'build'],
    exitCode: 1,
    stderr:
      'ERROR: failed to solve: unexpected status from HEAD request to https://mirror.gcr.io/v2/library/golang/manifests/sha256:eae2: 429 Too Many Requests\n',
  };

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [refusal, refusal, { args: ['buildx', 'build'], stdout: 'built\n' }],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 0,
    stdout: 'built\n',
    stderr: expect.stringContaining('429 Too Many Requests'),
    runs: 3,
    waits: ['30', '60'],
  });
});

test.each([
  'toomanyrequests: You have reached your unauthenticated pull rate limit.',
  'failed to resolve source metadata: unexpected HTTP status: 429',
  'ERROR: failed to solve: unexpected status from HEAD request to https://mirror.gcr.io/v2/library/golang/manifests/sha256:eae2: 429',
])('it runs the command again after %p', (message) => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [
      { args: ['buildx', 'build'], exitCode: 1, stderr: `${message}\n` },
      { args: ['buildx', 'build'] },
    ],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 0,
    stdout: '',
    stderr: expect.stringContaining(message),
    runs: 2,
    waits: ['30'],
  });
});

test('it runs the command four times by default, waiting 30, 60 and 120 seconds', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [{ args: ['buildx', 'build'], exitCode: 5, stderr: '429 Too Many Requests\n' }],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 5,
    stdout: '',
    stderr: expect.stringContaining('still rate-limited after 4 attempts'),
    runs: 4,
    waits: ['30', '60', '120'],
  });
});

test('it starts the waits at RETRY_DELAY_S and gives up after RETRY_ATTEMPTS runs', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [{ args: ['buildx', 'build'], exitCode: 1, stderr: '429 Too Many Requests\n' }],
  });

  expect(ctx.runScript({ RETRY_ATTEMPTS: '3', RETRY_DELAY_S: '5' })).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: expect.stringContaining('still rate-limited after 3 attempts'),
    runs: 3,
    waits: ['5', '10'],
  });
});

test.each([
  'ERROR: failed to solve: no such file',
  'ERROR: mirror.gcr.io/library/golang@sha256:ab429cd: not found',
  'ERROR: unexpected status from HEAD request to https://mirror.gcr.io/v2/library/golang/manifests/sha256:429abc: 404 Not Found',
])('it exits with the command status at once after %p', (message) => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [{ args: ['buildx', 'build'], exitCode: 7, stderr: `${message}\n` }],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 7,
    stdout: '',
    stderr: `${message}\n`,
    runs: 1,
    waits: [],
  });
});

test('it reads the 429 from stderr alone, and leaves a failure that prints one on stdout', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [{ args: ['buildx', 'build'], exitCode: 7, stdout: '429 Too Many Requests\n' }],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 7,
    stdout: '429 Too Many Requests\n',
    stderr: '',
    runs: 1,
    waits: [],
  });
});

test('it stops with the command status when the wait before a retry fails', () => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'sleep', { answers: [{ args: [], exitCode: 130 }] });

  createStubBin(ctx.stubsPath, 'docker', {
    answers: [{ args: ['buildx', 'build'], exitCode: 1, stderr: '429 Too Many Requests\n' }],
  });

  expect(ctx.runScript()).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: expect.stringContaining('the wait before attempt 2 failed'),
    runs: 1,
    waits: ['30'],
  });
});

test.each([
  { RETRY_ATTEMPTS: 'oops' },
  { RETRY_ATTEMPTS: '0' },
  { RETRY_ATTEMPTS: '9223372036854775808' },
  { RETRY_DELAY_S: '1.5' },
  { RETRY_DELAY_S: '08' },
])('it refuses %p before it runs the command', (env) => {
  const ctx = setupTest();

  createStubBin(ctx.stubsPath, 'docker');

  expect(ctx.runScript(env)).toStrictEqual({
    exitCode: 2,
    stdout: '',
    stderr: expect.stringContaining('takes a whole number'),
    runs: 0,
    waits: [],
  });
});
