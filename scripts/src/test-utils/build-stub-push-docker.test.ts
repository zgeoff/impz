import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { buildStubPushDocker } from './build-stub-push-docker';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-stub-push-docker-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('it prints what the registry gives for a push', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: '1: digest: sha256:abc size: 9' }),
  });

  const result = Bun.spawnSync(['docker', 'push', 'ghcr.io/example/imp:1'], {
    env: { PATH: ctx.directoryPath },
  });

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: '1: digest: sha256:abc size: 9\n',
  });
});

test('it passes a tag', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: '' }),
  });

  const command = ['docker', 'tag', 'imp:1', 'ghcr.io/example/imp:1'];

  expect(Bun.spawnSync(command, { env: { PATH: ctx.directoryPath } }).exitCode).toBe(0);
});

test('it refuses a push it is told to refuse', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'docker', {
    script: buildStubPushDocker({ pushed: '', isPushRefused: true }),
  });

  const result = Bun.spawnSync(['docker', 'push', 'ghcr.io/example/imp:1'], {
    env: { PATH: ctx.directoryPath },
  });

  expect(result.exitCode).toBe(1);
});
