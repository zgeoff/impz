import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { $ } from 'bun';

async function setupTest() {
  const repo = createTempDir('imp-check-mirrored-images');

  mkdirSync(join(repo.path, 'host'));

  await $`git init --quiet`.cwd(repo.path);

  return {
    writeDockerfile: async (text: string) => {
      writeFileSync(join(repo.path, 'host', 'Dockerfile'), text);

      await $`git add host/Dockerfile`.cwd(repo.path);
    },
    run: () =>
      $`bun ${join(import.meta.dir, 'check-mirrored-images.ts')}`.cwd(repo.path).nothrow().quiet(),
  };
}

test('it passes when each base of a tracked Dockerfile is in the mirror', async () => {
  const ctx = await setupTest();

  await ctx.writeDockerfile(
    `FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:${'c'.repeat(64)}\n`,
  );

  const result = await ctx.run();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });
});

test('it fails, naming the file and the image, for a base on Docker Hub', async () => {
  const ctx = await setupTest();

  await ctx.writeDockerfile('FROM busybox:1.37\n');

  const result = await ctx.run();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      'host/Dockerfile: busybox:1.37 is not a digest-pinned image of ghcr.io/zgeoff/impz-mirror/\n',
  });
});
