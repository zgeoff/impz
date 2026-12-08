import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-write-sums-hash-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'outputs'), '');

  return {
    sumsPath: join(directory, 'SHA256SUMS'),
    outputs: join(directory, 'outputs'),
    run: () =>
      $`bun ${join(import.meta.dir, 'write-sums-hash.ts')}`
        .env({
          ...process.env,
          GITHUB_OUTPUT: join(directory, 'outputs'),
          SUMS_PATH: join(directory, 'SHA256SUMS'),
        })
        .nothrow()
        .quiet(),
  };
}

test('it outputs the SHA-256 of SHA256SUMS', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.sumsPath, `${'a'.repeat(64)}  vmlinux\n`);

  const result = await ctx.run();

  expect(result.exitCode).toBe(0);

  expect(readFileSync(ctx.outputs, 'utf8')).toBe(
    'sums-sha256=d842c6dce96bdb5aa9276aed97a8ef803511d2497077b143e86c9733bc4e9e17\n',
  );
});

test('it fails and outputs nothing when SHA256SUMS is missing', async () => {
  const ctx = setupTest();

  const result = await ctx.run();

  expect(result.exitCode).not.toBe(0);
  expect(readFileSync(ctx.outputs, 'utf8')).toBe('');
});
