import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubBin } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';
import { $ } from 'bun';

async function setupTest() {
  const folder = createTempDir('imp-check-extensionless-shell');
  const repo = join(folder.path, 'repo');
  const stubs = join(folder.path, 'stubs');

  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(stubs);
  writeFileSync(join(repo, 'scripts', 'run'), '#!/bin/bash\necho hi\n');
  writeFileSync(join(repo, 'scripts', 'named.sh'), '#!/bin/bash\necho hi\n');
  writeFileSync(join(repo, 'scripts', 'tool'), '#!/usr/bin/env bun\nconsole.log(1);\n');

  await $`git init --quiet && git add scripts`.cwd(repo);

  return {
    stubs,
    run: () =>
      $`bun ${join(import.meta.dir, 'check-extensionless-shell.ts')}`
        .cwd(repo)
        .env({ ...process.env, PATH: `${stubs}:${process.env['PATH'] ?? ''}` })
        .nothrow()
        .quiet(),
  };
}

test('it checks the tracked shell scripts that have no .sh name, and no other file', async () => {
  const ctx = await setupTest();

  const shellcheck = createStubBin(ctx.stubs, 'shellcheck');
  const shfmt = createStubBin(ctx.stubs, 'shfmt');

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect([shellcheck.readCalls()[0]?.argv, shfmt.readCalls()[0]?.argv]).toStrictEqual([
    ['--external-sources', '--', 'scripts/run'],
    ['-d', '--', 'scripts/run'],
  ]);
});

test('it fails when shellcheck finds a defect', async () => {
  const ctx = await setupTest();

  createStubBin(ctx.stubs, 'shellcheck', { answers: [{ args: [], exitCode: 1 }] });
  createStubBin(ctx.stubs, 'shfmt');

  const result = await ctx.run();

  expect(result.exitCode).toBe(1);
});
