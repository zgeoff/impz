import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

interface Failures {
  readonly count: number;
  readonly status: number;

  // a mirror.gcr.io 429 like the one that failed host-image, when left out
  readonly message?: string;
}

// docker is a stand-in on PATH that fails the way its script says, counting its runs in a file,
// so a test can refuse the first runs and let a later one through.
function setupTest(failures: Failures) {
  const message =
    failures.message ??
    'ERROR: failed to solve: unexpected status from HEAD request to https://mirror.gcr.io/v2/library/golang/manifests/sha256:eae2: 429 Too Many Requests';

  const directory = mkdtempSync(join(tmpdir(), 'imp-retry-rate-limited-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const stubs = join(directory, 'stubs');
  const counter = join(directory, 'runs');

  createStubBin(stubs, 'docker', {
    script: [
      '#!/bin/bash',
      `runs=$(($(cat '${counter}' 2>/dev/null || echo 0) + 1))`,
      `echo "$runs" > '${counter}'`,
      `if [ "$runs" -le ${failures.count} ]; then`,
      `  echo '${message}' >&2`,
      `  exit ${failures.status}`,
      'fi',
      'echo built',
      '',
    ].join('\n'),
  });

  // sleep answers at once, and keeps each wait it was asked for
  createStubBin(stubs, 'sleep');

  const readCalls = (name: string) =>
    readStubCalls(stubs)
      .filter((call) => call.name === name)
      .map((call) => call.argv.join(' '));

  return {
    countRuns: () => readCalls('docker').length,
    readWaits: () => readCalls('sleep'),
    runScript: (env: Record<string, string> = {}) => {
      const result = Bun.spawnSync(
        [join(import.meta.dir, 'retry-rate-limited.sh'), 'docker', 'buildx', 'build', '.'],
        {
          env: {
            PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
            ...env,
          },
        },
      );

      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    },
  };
}

test('it runs the command again after a 429 and passes its stdout through', () => {
  const ctx = setupTest({ count: 2, status: 1 });
  const result = ctx.runScript();

  expect(result).toMatchObject({ exitCode: 0, stdout: 'built\n' });
  expect(result.stderr).toInclude('429 Too Many Requests');
  expect(ctx.countRuns()).toBe(3);
  expect(ctx.readWaits()).toStrictEqual(['30', '60']);
});

test('it runs the command again after a Docker Hub toomanyrequests refusal', () => {
  const ctx = setupTest({
    count: 1,
    status: 1,
    message: 'toomanyrequests: You have reached your unauthenticated pull rate limit.',
  });

  expect(ctx.runScript().exitCode).toBe(0);
  expect(ctx.countRuns()).toBe(2);
});

test('it exits with the command status at once on any other failure', () => {
  const ctx = setupTest({ count: 1, status: 7, message: 'ERROR: failed to solve: no such file' });

  expect(ctx.runScript().exitCode).toBe(7);
  expect(ctx.countRuns()).toBe(1);
});

test('it gives up with the command status after RETRY_ATTEMPTS runs', () => {
  const ctx = setupTest({ count: 99, status: 1 });
  const result = ctx.runScript({ RETRY_ATTEMPTS: '3' });

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toInclude('still rate-limited after 3 attempts');
  expect(ctx.countRuns()).toBe(3);
});

test.each([
  { RETRY_ATTEMPTS: 'oops' },
  { RETRY_ATTEMPTS: '0' },
  { RETRY_ATTEMPTS: '9223372036854775808' },
  { RETRY_DELAY_S: '1.5' },
  { RETRY_DELAY_S: '08' },
])('it refuses %p before it runs the command', (env) => {
  const ctx = setupTest({ count: 0, status: 0 });
  const result = ctx.runScript(env);

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toInclude('takes a whole number');
  expect(ctx.countRuns()).toBe(0);
});
