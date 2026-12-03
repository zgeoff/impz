import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';
import { $ } from 'bun';

async function setupTest() {
  const folder = createTempDir('imp-mirror-images');
  const repo = join(folder.path, 'repo');

  mkdirSync(join(repo, 'host'), { recursive: true });

  writeFileSync(
    join(repo, 'host', 'Dockerfile'),
    `FROM ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:${'d'.repeat(64)}\n`,
  );

  await $`git init --quiet && git add host/Dockerfile`.cwd(repo);

  return {
    stubs: folder.path,
    run: () =>
      $`bun ${join(import.meta.dir, 'mirror-images.ts')}`
        .cwd(repo)
        .env({ ...process.env, PATH: `${folder.path}:${process.env['PATH'] ?? ''}` })
        .nothrow()
        .quiet(),
  };
}

test('it copies an image that the mirror lacks, from Docker Hub, and keeps its digest', async () => {
  const ctx = await setupTest();

  const destination = `ghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:${'d'.repeat(64)}`;

  const docker = createStubBin(ctx.stubs, 'docker', {
    answers: [
      { args: ['buildx', 'imagetools', 'inspect'], exitCode: 1 },
      { args: ['buildx', 'imagetools', 'create'] },
      { args: ['buildx', 'imagetools', 'inspect'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect(docker.readCalls().map((call) => call.argv)).toStrictEqual([
    ['buildx', 'imagetools', 'inspect', destination],
    [
      'buildx',
      'imagetools',
      'create',
      '--tag',
      'ghcr.io/zgeoff/impz-mirror/library/busybox:1.37',
      `docker.io/library/busybox@sha256:${'d'.repeat(64)}`,
    ],
    ['buildx', 'imagetools', 'inspect', destination],
  ]);
});

test('it copies nothing that the mirror holds already', async () => {
  const ctx = await setupTest();

  const docker = createStubBin(ctx.stubs, 'docker', {
    answers: [{ args: ['buildx', 'imagetools', 'inspect'] }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(docker.readCalls().map((call) => call.argv[2])).toStrictEqual(['inspect']);
});

test('it fails when the copy leaves the pinned digest missing from the mirror', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.stubs, 'docker', {
    answers: [
      { args: ['buildx', 'imagetools', 'inspect'], exitCode: 1 },
      { args: ['buildx', 'imagetools', 'create'] },
    ],
  });

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('is still missing after the copy');
});
