import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const created = mkdtempSync(join(tmpdir(), 'imp-run-base-image-check-'));
  const tree = realpathSync(created);

  onTestFinished(() => {
    rmSync(tree, { recursive: true, force: true });
  });

  mkdirSync(join(tree, 'scripts', 'release'), { recursive: true });

  // a check script that prints the arguments it gets, and exits 2 on a count it does not take
  writeFileSync(
    join(tree, 'scripts', 'release', 'check-base-image.sh'),
    '#!/bin/sh\n[ "$#" -le 1 ] || [ "$#" -eq 2 ] || exit 2\nprintf "%s\\n" "$@"\n',
    { mode: 0o755 },
  );

  return {
    tree,
    runScript: (arch: string) =>
      $`bun ${join(import.meta.dir, 'run-base-image-check.ts')}`
        .env({
          ...process.env,
          GITHUB_WORKSPACE: tree,
          IMAGE_REF: 'ghcr.io/example/imp-base:1.2.3-x86_64',
          ARCH: arch,
        })
        .nothrow()
        .quiet(),
  };
}

test('it passes the image and its architecture to the check script of a tree with the arm64 guest', async () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.tree, 'kernel'));
  writeFileSync(join(ctx.tree, 'kernel', 'config-base-arm64'), '');

  const result = await ctx.runScript('x86_64');

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: 'ghcr.io/example/imp-base:1.2.3-x86_64\nx86_64\n',
  });
});

test('it passes the image alone to the check script of a tree from before the arm64 guest', async () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.tree, 'scripts', 'release', 'check-base-image.sh'),
    '#!/bin/sh\n[ "$#" -eq 1 ] || { echo "usage: $0 IMAGE" >&2; exit 2; }\nprintf "%s\\n" "$@"\n',
    { mode: 0o755 },
  );

  const result = await ctx.runScript('x86_64');

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: 'ghcr.io/example/imp-base:1.2.3-x86_64\n',
  });
});

test('it exits with the exit code of a check script that fails', async () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.tree, 'scripts', 'release', 'check-base-image.sh'),
    '#!/bin/sh\nexit 3\n',
    {
      mode: 0o755,
    },
  );

  const result = await ctx.runScript('x86_64');

  expect(result.exitCode).toBe(3);
});

test('it fails when the tree has no check script', async () => {
  const ctx = setupTest();

  rmSync(join(ctx.tree, 'scripts', 'release', 'check-base-image.sh'));

  const result = await ctx.runScript('x86_64');

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'the checked-out tree has no check-base-image.sh in scripts/release, scripts or host\n',
  });
});
