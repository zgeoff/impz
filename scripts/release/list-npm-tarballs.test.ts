import { expect, onTestFinished, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'imp-list-npm-tarballs-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };

  for (const folder of ['adapters/client', 'testing/testing', 'apps/pulumi']) {
    write(
      `${folder}/package.json`,
      JSON.stringify({ name: `@impz/${folder.split('/')[1]}`, version: '1.2.3' }),
    );
  }

  write('release-npm/impz-client-1.2.3.tgz', 'client tarball');
  write('build/npm/impz-testing-1.2.3.tgz', 'testing tarball');
  write('build/npm/impz-pulumi-1.2.3.tgz', 'pulumi tarball');
  write('outputs', '');

  return {
    root,
    digest: (text: string) => createHash('sha256').update(text).digest('hex'),
    exists: (path: string) => existsSync(join(root, path)),
    run: (flags: Record<string, string>) =>
      $`bun ${join(import.meta.dir, 'list-npm-tarballs.ts')}`
        .env({
          ...process.env,
          GITHUB_WORKSPACE: root,
          GITHUB_OUTPUT: join(root, 'outputs'),
          ...flags,
        })
        .nothrow()
        .quiet(),
    readPacked: (): unknown => {
      const line = readFileSync(join(root, 'outputs'), 'utf8').trim();

      return JSON.parse(line.replace(/^packed=/u, ''));
    },
  };
}

test('it lists the client alone when neither of the other packages is turned on', async () => {
  const ctx = setupTest();

  const result = await ctx.run({ TESTING_ENABLED: '', PULUMI_ENABLED: '' });

  expect(result.exitCode).toBe(0);

  expect(ctx.readPacked()).toStrictEqual([
    {
      folder: 'adapters/client',
      name: '@impz/client',
      version: '1.2.3',
      file: 'impz-client-1.2.3.tgz',
      sha256: ctx.digest('client tarball'),
    },
  ]);

  expect(ctx.exists('release-npm/impz-testing-1.2.3.tgz')).toBe(false);
});

test('it lists a package that the repo turned on, and gathers its tarball beside the client', async () => {
  const ctx = setupTest();

  const result = await ctx.run({ TESTING_ENABLED: 'true', PULUMI_ENABLED: 'true' });

  expect(result.exitCode).toBe(0);

  expect(ctx.readPacked()).toStrictEqual([
    expect.objectContaining({ folder: 'adapters/client' }),
    {
      folder: 'testing/testing',
      name: '@impz/testing',
      version: '1.2.3',
      file: 'impz-testing-1.2.3.tgz',
      sha256: ctx.digest('testing tarball'),
    },
    {
      folder: 'apps/pulumi',
      name: '@impz/pulumi',
      version: '1.2.3',
      file: 'impz-pulumi-1.2.3.tgz',
      sha256: ctx.digest('pulumi tarball'),
    },
  ]);

  expect(ctx.exists('release-npm/impz-testing-1.2.3.tgz')).toBe(true);
  expect(ctx.exists('release-npm/impz-pulumi-1.2.3.tgz')).toBe(true);
});

test('it fails when a turned-on package has no tarball', async () => {
  const ctx = setupTest();

  rmSync(join(ctx.root, 'build/npm/impz-testing-1.2.3.tgz'));

  const result = await ctx.run({ TESTING_ENABLED: 'true', PULUMI_ENABLED: '' });

  expect(result.exitCode).not.toBe(0);
});
