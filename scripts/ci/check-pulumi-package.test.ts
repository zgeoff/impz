import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPulumiPackage } from './check-pulumi-package.ts';

// The folder holds a stand-in for each release script the step runs.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-check-pulumi-package-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    directory,
    checked: join(directory, 'checked'),
  };
}

test('it hands the packed tarball to the check', async () => {
  const ctx = setupTest();

  writeFileSync(
    join(ctx.directory, 'pack-pulumi.sh'),
    `#!/bin/sh\necho /out/impz-pulumi-1.0.0.tgz\n`,
    { mode: 0o755 },
  );

  writeFileSync(
    join(ctx.directory, 'check-pulumi-package.sh'),
    `#!/bin/sh\necho "$1" > '${ctx.checked}'\n`,
    { mode: 0o755 },
  );

  await checkPulumiPackage(ctx.directory);

  expect(readFileSync(ctx.checked, 'utf8')).toBe('/out/impz-pulumi-1.0.0.tgz\n');
});

test('it fails when the pack fails, and runs no check', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directory, 'pack-pulumi.sh'), `#!/bin/sh\nexit 3\n`, { mode: 0o755 });

  writeFileSync(
    join(ctx.directory, 'check-pulumi-package.sh'),
    `#!/bin/sh\necho "$1" > '${ctx.checked}'\n`,
    { mode: 0o755 },
  );

  const error = await checkPulumiPackage(ctx.directory).catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(Error);
  expect(existsSync(ctx.checked)).toBe(false);
});

test('it fails when the pack prints no path', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directory, 'pack-pulumi.sh'), `#!/bin/sh\ntrue\n`, { mode: 0o755 });

  writeFileSync(
    join(ctx.directory, 'check-pulumi-package.sh'),
    `#!/bin/sh\necho "$1" > '${ctx.checked}'\n`,
    { mode: 0o755 },
  );

  const error = await checkPulumiPackage(ctx.directory).catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain('printed no tarball path');
  expect(existsSync(ctx.checked)).toBe(false);
});

test('it fails when the check fails', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directory, 'pack-pulumi.sh'), `#!/bin/sh\necho /out/x.tgz\n`, {
    mode: 0o755,
  });

  writeFileSync(join(ctx.directory, 'check-pulumi-package.sh'), `#!/bin/sh\nexit 1\n`, {
    mode: 0o755,
  });

  const error = await checkPulumiPackage(ctx.directory).catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(Error);
});
