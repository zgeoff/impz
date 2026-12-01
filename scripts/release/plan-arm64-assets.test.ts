import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-plan-arm64-assets-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'outputs'), '');
  mkdirSync(join(directory, 'tree', 'scripts', 'release'), { recursive: true });

  return {
    tree: join(directory, 'tree'),
    outputs: join(directory, 'outputs'),
    scriptPath: join(import.meta.dir, 'plan-arm64-assets.ts'),
  };
}

test('it builds the arm64 assets of a tree that has build-arm64-assets.sh', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.tree, 'scripts', 'release', 'build-arm64-assets.sh'), '');

  const result = await $`bun ${ctx.scriptPath}`
    .env({ ...process.env, GITHUB_WORKSPACE: ctx.tree, GITHUB_OUTPUT: ctx.outputs })
    .nothrow()
    .quiet();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe('build=true\n');
});

test('it skips a tree from before the arm64 guest and says why', async () => {
  const ctx = setupTest();

  const result = await $`bun ${ctx.scriptPath}`
    .env({ ...process.env, GITHUB_WORKSPACE: ctx.tree, GITHUB_OUTPUT: ctx.outputs })
    .nothrow()
    .quiet();

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    outputs: readFileSync(ctx.outputs, 'utf8'),
  }).toStrictEqual({
    exitCode: 0,
    stdout: '::notice::this tree predates the arm64 guest, so the release has no arm64 assets\n',
    outputs: 'build=false\n',
  });
});
