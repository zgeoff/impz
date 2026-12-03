import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

// Each tarball holds a shell script that prints a port, in place of the compiled plugin.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-check-pulumi-plugin-'));
  const dist = join(directory, 'dist');
  const source = join(directory, 'source');

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(dist);
  mkdirSync(source);

  const executable = join(source, 'pulumi-resource-impz');

  writeFileSync(executable, '#!/bin/sh\necho 41234\nexec sleep 30\n');
  chmodSync(executable, 0o755);

  return {
    targets: ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'],
    dist,
    source,
    packTargets: (targets: readonly string[]) =>
      Promise.all(
        targets.map(
          (target) =>
            $`tar -czf ${join(dist, `pulumi-resource-impz-v1.2.3-${target}.tar.gz`)} -C ${source} pulumi-resource-impz`,
        ),
      ),
    packTarget: (target: string, ...files: readonly string[]) =>
      $`tar -czf ${join(dist, `pulumi-resource-impz-v1.2.3-${target}.tar.gz`)} -C ${source} ${files.length > 0 ? files : ['pulumi-resource-impz']}`,
    runScript: () =>
      $`bash ${join(import.meta.dir, 'check-pulumi-plugin.sh')} 1.2.3 ${dist}`.nothrow().quiet(),
  };
}

test('it passes when every os and arch has a tarball with the executable at its root', async () => {
  const ctx = setupTest();

  await ctx.packTargets(ctx.targets);

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(0);
});

test('it fails when a target has no tarball', async () => {
  const ctx = setupTest();

  await ctx.packTargets(ctx.targets.slice(1));

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('no pulumi-resource-impz-v1.2.3-linux-amd64.tar.gz');
});

test('it fails when a tarball holds anything beside the executable', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.source, 'extra'), 'x');

  await ctx.packTargets(ctx.targets);
  await ctx.packTarget('darwin-arm64', 'pulumi-resource-impz', 'extra');

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('darwin-arm64.tar.gz holds more or less');
});

test('it fails when a foreign tarball holds a dangling symlink in place of the executable', async () => {
  const ctx = setupTest();
  const foreign = join(ctx.source, '..', 'foreign');

  mkdirSync(foreign);
  symlinkSync('/nonexistent/plugin', join(foreign, 'pulumi-resource-impz'));

  await ctx.packTargets(ctx.targets);

  await $`tar -czf ${join(ctx.dist, 'pulumi-resource-impz-v1.2.3-darwin-arm64.tar.gz')} -C ${foreign} pulumi-resource-impz`;

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('darwin-arm64.tar.gz holds more or less');
});

test('it fails when a foreign tarball holds an executable with no content', async () => {
  const ctx = setupTest();
  const foreign = join(ctx.source, '..', 'foreign');
  const empty = join(foreign, 'pulumi-resource-impz');

  mkdirSync(foreign);
  writeFileSync(empty, '');
  chmodSync(empty, 0o755);

  await ctx.packTargets(ctx.targets);

  await $`tar -czf ${join(ctx.dist, 'pulumi-resource-impz-v1.2.3-darwin-amd64.tar.gz')} -C ${foreign} pulumi-resource-impz`;

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('darwin-amd64.tar.gz holds more or less');
});

test('it fails when the executable lacks its execute bit', async () => {
  const ctx = setupTest();
  const foreign = join(ctx.source, '..', 'foreign');
  const plain = join(foreign, 'pulumi-resource-impz');

  mkdirSync(foreign);
  writeFileSync(plain, 'x');
  chmodSync(plain, 0o644);

  await ctx.packTargets(ctx.targets);

  await $`tar -czf ${join(ctx.dist, 'pulumi-resource-impz-v1.2.3-linux-arm64.tar.gz')} -C ${foreign} pulumi-resource-impz`;

  const result = await ctx.runScript();

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain('linux-arm64.tar.gz holds more or less');
});
