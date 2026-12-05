import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-plan-version-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'outputs'), '');

  return {
    tree: directory,
    outputs: join(directory, 'outputs'),
    run: () =>
      $`bun ${join(import.meta.dir, 'plan-version.ts')}`
        .env({
          ...process.env,
          GITHUB_OUTPUT: join(directory, 'outputs'),
          GITHUB_WORKSPACE: directory,
        })
        .nothrow()
        .quiet(),
  };
}

test('it takes the version of the commit under test from package.json', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.tree, 'package.json'), '{ "name": "impz", "version": "6.2.0" }\n');

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe('version=6.2.0\n');
});

test('it fails when package.json holds no version', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.tree, 'package.json'), '{ "name": "impz" }\n');

  const result = await ctx.run();

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'package.json holds no version\n',
  });

  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');
});
