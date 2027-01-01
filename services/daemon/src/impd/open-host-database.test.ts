import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'impd-worker-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { path: join(directory, 'imp.sqlite') };
}

test('it logs and exits for the supervisor when the idle host database worker dies', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `
        import { setupLogging } from '../platform/process/setup-logging';
        import { openHostDatabase } from './open-host-database';
        setupLogging([]);
        let thread;
        process.once('worker', worker => { thread = worker; });
        const db = await openHostDatabase(process.argv[1], Date.now);
        await db.log.readHead();
        await thread.terminate();
        process.exit(2);
      `,
      ctx.path,
    ],
    { cwd: import.meta.dir, timeout: 5000 },
  );

  expect(result.stdout.toString()).toContain('FATAL impd.storage lost the SQLite worker');
  expect(result.exitCode).toBe(1);
});
