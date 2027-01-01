import { Database } from 'bun:sqlite';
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

test.each([
  { moment: 'before', tables: [] },
  { moment: 'after', tables: [{ name: 'orchard' }] },
] as const)(
  'it exits before a caller hears of a commit when the worker dies just $moment it',
  (row) => {
    const ctx = setupTest();

    // a caller that hears of the commit, or of its failure, exits with another code
    const result = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
        import { sql } from 'kysely';
        import { setupLogging } from '../platform/process/setup-logging';
        import { openHostDatabase } from './open-host-database';
        setupLogging([]);
        let thread;
        process.once('worker', worker => { thread = worker; });
        const db = await openHostDatabase(process.argv[1], Date.now);
        await db.log.readHead();
        const send = thread.postMessage.bind(thread);
        thread.postMessage = (message, transfer) => {
          if (message?.sql !== 'commit') return send(message, transfer);
          if (process.argv[2] === 'before') return void thread.terminate();
          thread.removeAllListeners('message');
          thread.once('message', () => thread.terminate());
          send(message, transfer);
        };
        await db.transaction().execute(trx => sql\`create table orchard (id)\`.execute(trx)).then(
          () => process.exit(2),
          () => process.exit(3),
        );
      `,
        ctx.path,
        row.moment,
      ],
      { cwd: import.meta.dir, timeout: 5000 },
    );

    using file = new Database(ctx.path, { readonly: true });

    const tables = file.query("SELECT name FROM sqlite_master WHERE name = 'orchard'").all();

    expect({ exitCode: result.exitCode, tables }).toStrictEqual({
      exitCode: 1,
      tables: [...row.tables],
    });
  },
);
