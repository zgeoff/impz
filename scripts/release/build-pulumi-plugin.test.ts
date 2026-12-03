import { expect, onTestFinished, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

// The script runs from a copy in a made-up tree whose plugin is a few lines, so each test compiles
// a real executable for the host's own target, which needs no download.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-pulumi-plugin-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const tree = join(directory, 'tree');
  const release = join(tree, 'scripts', 'release');
  const source = join(tree, 'packages', 'pulumi', 'src');

  mkdirSync(release, { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(join(directory, 'extract'));

  copyFileSync(
    join(import.meta.dir, 'build-pulumi-plugin.sh'),
    join(release, 'build-pulumi-plugin.sh'),
  );

  writeFileSync(
    join(tree, 'packages', 'pulumi', 'package.json'),
    JSON.stringify({ name: '@impz/pulumi', version: '4.5.6' }),
  );

  writeFileSync(
    join(source, 'main.ts'),
    "console.log('plugin', process.argv.slice(2).join(' '));\n",
  );

  const hostTarget = `${process.platform}-${process.arch}`;

  return {
    hostTarget,
    hostPlatform: process.platform,
    dist: join(tree, 'dist'),
    extract: join(directory, 'extract'),
    runScript: (...targets: readonly string[]) =>
      $`bash ${join(release, 'build-pulumi-plugin.sh')} ${targets}`
        .env({ ...process.env, IMP_DIST: join(tree, 'dist') })
        .nothrow()
        .quiet(),
  };
}

test('it packs an executable at the root of a tarball named for the version, os and arch', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript(ctx.hostTarget);

  const [tarball] = readdirSync(ctx.dist);

  expect(result.exitCode).toBe(0);

  // Pulumi names the arch as Go does, so an x64 host's tarball says amd64
  expect(tarball).toMatch(
    new RegExp(
      `^pulumi-resource-impz-v4\\.5\\.6-${ctx.hostPlatform}-(?:amd64|arm64)\\.tar\\.gz$`,
      'v',
    ),
  );

  const listing = await $`tar -tzf ${join(ctx.dist, tarball ?? '')}`.text();

  expect(listing.trim().replace(/^\.\//v, '')).toBe('pulumi-resource-impz');

  await $`tar -xzf ${join(ctx.dist, tarball ?? '')} -C ${ctx.extract}`;

  const executable = join(ctx.extract, 'pulumi-resource-impz');

  expect(statSync(executable).mode & 0o111).not.toBe(0);

  const ran = await $`${executable} 127.0.0.1:1`.text();

  expect(ran.trim()).toBe('plugin 127.0.0.1:1');
});

test('it refuses a target it does not know', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript('linux-riscv');

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('unknown target linux-riscv');
});
