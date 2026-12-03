import { expect, onTestFinished, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { $ } from 'bun';

// The script runs from a copy in a made-up tree, whose build-cli.sh and docker are stand-ins: the
// script finds the tree from its own place.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-build-release-assets-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const tree = join(directory, 'tree');
  const release = join(tree, 'scripts', 'release');
  const arm64 = join(directory, 'arm64-assets');
  const stubs = join(directory, 'stubs');

  mkdirSync(release, { recursive: true });
  mkdirSync(arm64);

  copyFileSync(
    join(import.meta.dir, 'build-release-assets.sh'),
    join(release, 'build-release-assets.sh'),
  );

  writeFileSync(
    join(release, 'build-cli.sh'),
    '#!/bin/bash\nprintf cli >"$IMP_DIST/imp-linux-x64"\n',
  );

  chmodSync(join(release, 'build-cli.sh'), 0o755);

  // the system-files build leaves the x86_64 kernel and drive in its output folder
  createStubBin(stubs, 'docker', {
    script: `#!/bin/bash
for arg in "$@"; do
  case "$arg" in
    type=local,dest=*) dest=\${arg#type=local,dest=} ;;
  esac
done
printf kernel >"$dest/vmlinux"
printf drive >"$dest/imp-system.squashfs"
exit 0`,
  });

  return {
    directoryPath: directory,
    arm64Dir: arm64,
    tree,
    release,
    dist: join(tree, 'dist'),
    runScript: (env: Readonly<Record<string, string>>) =>
      $`bash ${join(release, 'build-release-assets.sh')}`
        .env({ ...process.env, PATH: `${stubs}:${process.env['PATH'] ?? ''}`, ...env })
        .nothrow()
        .quiet(),
  };
}

test('it lists both arm64 assets in SHA256SUMS beside the x86_64 ones, with the bytes it was given', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.arm64Dir, 'Image-arm64'), 'arm64 kernel');
  writeFileSync(join(ctx.arm64Dir, 'imp-system-arm64.squashfs'), 'arm64 drive');

  const result = await ctx.runScript({ IMP_ARM64_ASSETS: ctx.arm64Dir });

  const sums = readFileSync(join(ctx.dist, 'SHA256SUMS'), 'utf8');

  expect(result.exitCode).toBe(0);

  expect(
    sums
      .trimEnd()
      .split('\n')
      .map((line) => line.split('  ')[1]),
  ).toStrictEqual([
    'Image-arm64',
    'imp-linux-x64',
    'imp-system-arm64.squashfs',
    'imp-system.squashfs',
    'vmlinux',
  ]);

  expect(readFileSync(join(ctx.dist, 'Image-arm64'), 'utf8')).toBe('arm64 kernel');
  expect(readFileSync(join(ctx.dist, 'imp-system-arm64.squashfs'), 'utf8')).toBe('arm64 drive');
});

test('it lists no arm64 asset when IMP_ARM64_ASSETS is empty', async () => {
  const ctx = setupTest();

  const result = await ctx.runScript({ IMP_ARM64_ASSETS: '' });

  const sums = readFileSync(join(ctx.dist, 'SHA256SUMS'), 'utf8');

  expect(result.exitCode).toBe(0);

  expect(
    sums
      .trimEnd()
      .split('\n')
      .map((line) => line.split('  ')[1]),
  ).toStrictEqual(['imp-linux-x64', 'imp-system.squashfs', 'vmlinux']);
});

test('it fails when the arm64 folder lacks an asset, so a release never goes out half done', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.arm64Dir, 'Image-arm64'), 'arm64 kernel');

  const result = await ctx.runScript({ IMP_ARM64_ASSETS: ctx.arm64Dir });

  expect(result.exitCode).not.toBe(0);
});

test('it lists the Pulumi plugin tarballs in SHA256SUMS when the tree has the provider', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.tree, 'packages', 'pulumi', 'src'), { recursive: true });

  writeFileSync(
    join(ctx.release, 'build-pulumi-plugin.sh'),
    '#!/bin/bash\nprintf plugin >"$IMP_DIST/pulumi-resource-impz-v1.2.3-linux-amd64.tar.gz"\n',
    { mode: 0o755 },
  );

  writeFileSync(join(ctx.release, 'check-pulumi-plugin.sh'), '#!/bin/bash\nexit 0\n', {
    mode: 0o755,
  });

  writeFileSync(join(ctx.tree, 'packages', 'pulumi', 'package.json'), '{"version":"1.2.3"}');

  const result = await ctx.runScript({ IMP_ARM64_ASSETS: '' });

  const sums = readFileSync(join(ctx.dist, 'SHA256SUMS'), 'utf8');

  expect(result.exitCode).toBe(0);

  expect(
    sums
      .trimEnd()
      .split('\n')
      .map((line) => line.split('  ')[1]),
  ).toStrictEqual([
    'imp-linux-x64',
    'imp-system.squashfs',
    'pulumi-resource-impz-v1.2.3-linux-amd64.tar.gz',
    'vmlinux',
  ]);
});
