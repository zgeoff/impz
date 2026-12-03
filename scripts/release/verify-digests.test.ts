import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDigests } from './verify-digests.ts';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-verify-digests-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  writeFileSync(join(directory, 'impz-linux-x64'), 'hello');

  return { directory };
}

test('#verifyDigests returns the files whose digests match', () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.directory, 'sums'),
    `${'2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'}  impz-linux-x64\n`,
  );

  expect(verifyDigests(ctx.directory, 'sums')).toStrictEqual(['impz-linux-x64']);
});

test('#verifyDigests throws when a file differs from its digest', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directory, 'sums'), `${'0'.repeat(64)}  impz-linux-x64\n`);

  expect(() => verifyDigests(ctx.directory, 'sums')).toThrow('impz-linux-x64 has the SHA-256');
});

test('#verifyDigests throws when the digest file lists nothing', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directory, 'sums'), '\n');

  expect(() => verifyDigests(ctx.directory, 'sums')).toThrow('lists no file');
});
