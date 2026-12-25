import { expect, onTestFinished, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitFreeEnv } from '@impz/e2e-harness/create-git-free-env';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// The script reads the tree around it, as git lists it, so each test runs a copy of it in a small
// tree of its own, with docker replaced by a stand-in that writes every file a build can output.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-check-reproducible-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const tree = join(directory, 'tree');
  const stubs = join(directory, 'stubs');
  const refusal = join(directory, 'refuse-next-build');

  mkdirSync(join(tree, 'scripts', 'release'), { recursive: true });
  mkdirSync(join(tree, 'scripts', 'ci'));
  mkdirSync(join(tree, 'services', 'daemon', 'src'), { recursive: true });
  mkdirSync(join(tree, 'host'));
  writeFileSync(join(tree, 'services', 'daemon', 'src', 'main.ts'), '// main\n');
  writeFileSync(join(tree, 'host', 'Dockerfile'), 'FROM scratch\n');

  Bun.spawnSync(['git', 'init', '-q', tree], { env: createGitFreeEnv(process.env) });

  copyFileSync(
    join(import.meta.dir, 'check-reproducible.sh'),
    join(tree, 'scripts', 'release', 'check-reproducible.sh'),
  );

  copyFileSync(
    join(import.meta.dir, '..', 'ci', 'retry-rate-limited.sh'),
    join(tree, 'scripts', 'ci', 'retry-rate-limited.sh'),
  );

  createStubBin(stubs, 'docker', {
    script: [
      '#!/bin/bash',
      `if [ "$1 $2" = "buildx build" ] && [ -e '${refusal}' ]; then`,
      `  rm '${refusal}'`,
      '  echo "ERROR: failed to solve: 429 Too Many Requests" >&2',
      '  exit 1',
      'fi',
      'if [ "$1 $2" = "buildx build" ]; then',
      '  for argument in "$@"; do',
      '    case "$argument" in type=local,dest=*) dest=$(echo "$argument" | cut -d= -f3) ;; esac',
      '  done',
      '  mkdir -p "$dest"',
      '  for name in vmlinux Image-arm64 imp-system.squashfs imp-system-arm64.squashfs; do',
      '    echo "$name" > "$dest/$name"',
      '  done',
      'fi',
      '',
    ].join('\n'),
  });

  createStubBin(stubs, 'sleep');

  return {
    refuseNextBuild: () => {
      writeFileSync(refusal, '');
    },
    readBuilderCreations: () =>
      readStubCalls(stubs)
        .filter((call) => call.argv[0] === 'buildx' && call.argv[1] === 'create')
        .map((call) => call.argv.join(' ')),
    readBuildPlatforms: () =>
      readStubCalls(stubs)
        .filter((call) => call.argv[0] === 'buildx' && call.argv[1] === 'build')
        .map((call) => call.argv[call.argv.indexOf('--platform') + 1]),
    runScript: (args: string[]) => {
      const result = Bun.spawnSync(
        [join(tree, 'scripts', 'release', 'check-reproducible.sh'), ...args],
        {
          cwd: tree,
          env: {
            ...createGitFreeEnv(process.env),
            PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
          },
        },
      );

      return { exitCode: result.exitCode, stdout: result.stdout.toString() };
    },
  };
}

test.each<{ arch: string[]; platform: string; files: string[] }>([
  { arch: [], platform: 'linux/amd64', files: ['imp-system.squashfs', 'vmlinux'] },
  { arch: ['x86_64'], platform: 'linux/amd64', files: ['imp-system.squashfs', 'vmlinux'] },
  {
    arch: ['arm64'],
    platform: 'linux/arm64',
    files: ['Image-arm64', 'imp-system-arm64.squashfs'],
  },
])(
  'it builds all three times for $platform and compares $files when the architecture is $arch',
  (row) => {
    const ctx = setupTest();
    const result = ctx.runScript(row.arch);

    expect(result.exitCode).toBe(0);

    expect(
      result.stdout
        .split('\n')
        .filter((line) => line.includes('  '))
        .map((line) => line.split('  ')[1] ?? '')
        .toSorted((left, right) => left.localeCompare(right)),
    ).toStrictEqual(row.files);

    expect(ctx.readBuildPlatforms()).toStrictEqual([row.platform, row.platform, row.platform]);
  },
);

test('it builds again after a registry 429 and still compares all three builds', () => {
  const ctx = setupTest();

  ctx.refuseNextBuild();

  const result = ctx.runScript([]);

  expect({ exitCode: result.exitCode, platforms: ctx.readBuildPlatforms() }).toStrictEqual({
    exitCode: 0,
    platforms: ['linux/amd64', 'linux/amd64', 'linux/amd64', 'linux/amd64'],
  });
});

test('it refuses an architecture it does not know and builds nothing', () => {
  const ctx = setupTest();
  const result = ctx.runScript(['riscv64']);

  expect(result.exitCode).toBe(2);
  expect(ctx.readBuildPlatforms()).toStrictEqual([]);
});

test('it creates its fresh builder with the image option set to a pinned mirror.gcr.io BuildKit', () => {
  const ctx = setupTest();
  const result = ctx.runScript([]);

  expect(result.exitCode).toBe(0);

  expect(ctx.readBuilderCreations()).toStrictEqual([
    expect.stringMatching(
      /^buildx create --name imp-reproducible-\d+ --driver docker-container --driver-opt image=mirror\.gcr\.io\/moby\/buildkit:v[^@]+@sha256:[0-9a-f]{64}$/u,
    ),
  ]);
});
