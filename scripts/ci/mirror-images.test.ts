import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';
import { $ } from 'bun';

function setupTest() {
  const folder = createTempDir('imp-mirror-images');
  const scripts = join(folder.path, 'scripts');

  mkdirSync(scripts, { recursive: true });

  for (const name of ['mirror-images.ts', 'collect-mirror-copies.ts']) {
    copyFileSync(join(import.meta.dir, name), join(scripts, name));
  }

  writeFileSync(
    join(scripts, 'mirrored-images.txt'),
    `# a comment\nghcr.io/zgeoff/impz-mirror/library/busybox:1.37@sha256:${'d'.repeat(64)}\n`,
  );

  return {
    stubs: folder.path,
    run: () =>
      $`bun ${join(scripts, 'mirror-images.ts')}`
        .env({ ...process.env, PATH: `${folder.path}:${process.env['PATH'] ?? ''}` })
        .nothrow()
        .quiet(),
  };
}

test('it copies an image that the mirror lacks, from Docker Hub, and keeps its digest', async () => {
  const ctx = setupTest();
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
      '--prefer-index=false',
      '--tag',
      'ghcr.io/zgeoff/impz-mirror/library/busybox:1.37',
      '--tag',
      `ghcr.io/zgeoff/impz-mirror/library/busybox:sha256-${'d'.repeat(64)}`,
      `docker.io/library/busybox@sha256:${'d'.repeat(64)}`,
    ],
    ['buildx', 'imagetools', 'inspect', destination],
  ]);
});

test('it copies nothing that the mirror holds already', async () => {
  const ctx = setupTest();

  const docker = createStubBin(ctx.stubs, 'docker', {
    answers: [{ args: ['buildx', 'imagetools', 'inspect'] }],
  });

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(docker.readCalls().map((call) => call.argv[2])).toStrictEqual(['inspect']);
});

test('it fails when the copy leaves the pinned digest missing from the mirror', async () => {
  const ctx = setupTest();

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
