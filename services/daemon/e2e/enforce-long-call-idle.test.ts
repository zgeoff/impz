import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '@impz/e2e-harness/config';
import { E2E_IMAGES } from '@impz/e2e-harness/e2e-images';
import { REPO_ROOT, instance, readToken } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImageIfPresent } from '@impz/e2e-harness/reset-baseline';
import { createInstanceClient } from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { writeBuildContext } from '@impz/e2e-harness/write-build-context';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  // Under the repo: dev.sh mounts it at the same path in the container, so
  // impd finds an on-host build's directory.
  await mkdir(join(REPO_ROOT, '.cache', 'e2e'), { recursive: true });

  const buildRoot = await mkdtemp(join(REPO_ROOT, '.cache', 'e2e', 'build-'));

  stack.defer(() => rm(buildRoot, { recursive: true, force: true }));

  return { prefix: getSuitePrefix('images'), stack, client, buildRoot };
}

// Bun reads its fetch idle limit only at startup, so the calls run in a child
// Bun with 1 s, which ends a silent fetch after about 8 s. An on-host build
// answers once, when it ends, so its RUN step's sleep keeps the call silent.
test('it answers an on-host build that stays silent past Bun’s fetch idle limit, where a plain fetch of the same call gives up', async () => {
  const ctx = await setupTest();

  const longName = `${ctx.prefix}idle-long`;
  const controlName = `${ctx.prefix}idle-control`;
  const startedAtMs = Date.now();

  // the start time keeps the builder's layer cache from skipping the sleep
  const longDir = await writeBuildContext(
    ctx.buildRoot,
    'long',
    `FROM ${E2E_IMAGES.busybox}\nRUN echo ${String(startedAtMs)} > /started && sleep 10\n`,
  );

  const controlDir = await writeBuildContext(
    ctx.buildRoot,
    'control',
    `FROM ${E2E_IMAGES.busybox}\nRUN echo ${String(startedAtMs)} control > /started && sleep 30\n`,
  );

  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, longName));
  registerRemoval(ctx.stack, config.keep, () => removeImageIfPresent(ctx.client, controlName));

  const token = await readToken();

  // The token goes in on stdin, and the child's environment drops IMP_TOKEN:
  // a process's arguments and environment are readable in /proc.
  const { IMP_TOKEN: _rootToken, ...childEnv } = process.env;

  const child = Bun.spawn(
    [
      process.execPath,
      Bun.resolveSync('@impz/e2e-harness/run-idle-limited-builds', import.meta.dir),
    ],
    {
      env: { ...childEnv, BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1' },
      stdin: new Blob([
        JSON.stringify({
          url: instance.apiUrl,
          token,
          long: { contextDir: longDir, name: longName },
          control: { contextDir: controlDir, name: controlName },
        }),
      ]),
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );

  ctx.stack.defer(() => {
    child.kill();
  });

  const output = await new Response(child.stdout).text();

  const result: unknown = JSON.parse(output);

  expect(result).toStrictEqual({
    long: {
      isOk: true,
      name: longName,
      elapsedMs: expect.toBeWithin(10_000, 60_000),
    },
    control: { isOk: false, error: 'TimeoutError' },
  });
});
