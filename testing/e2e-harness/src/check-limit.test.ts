import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The config reads the environment once, when it loads, so each test loads
// it in a child process with only the variables the test gives.

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-limit-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('it passes a time within the limit in an acceptance run', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `import { checkLimit } from ${JSON.stringify(join(import.meta.dir, 'check-limit.ts'))}; checkLimit('impz create', 500, 500);`,
    ],
    { cwd: ctx.directoryPath, env: { PATH: process.env['PATH'] ?? '', E2E_ACCEPTANCE: '1' } },
  );

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({ exitCode: 0, stdout: '', stderr: '' });
});

test('it fails a time over the limit in an acceptance run', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `import { checkLimit } from ${JSON.stringify(join(import.meta.dir, 'check-limit.ts'))}; checkLimit('impz create', 501, 500);`,
    ],
    { cwd: ctx.directoryPath, env: { PATH: process.env['PATH'] ?? '', E2E_ACCEPTANCE: '1' } },
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toInclude('impz create took 501 ms, over the 500 ms limit');
});

test('it warns of a time over the limit outside an acceptance run', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `import { checkLimit } from ${JSON.stringify(join(import.meta.dir, 'check-limit.ts'))}; checkLimit('impz create', 501, 500);`,
    ],
    { cwd: ctx.directoryPath, env: { PATH: process.env['PATH'] ?? '' } },
  );

  expect({ exitCode: result.exitCode, stdout: result.stdout.toString() }).toStrictEqual({
    exitCode: 0,
    stdout: '    warning: impz create took 501 ms, over the 500 ms limit\n',
  });
});
