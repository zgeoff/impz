import { readFileSync } from 'node:fs';
import invariant from 'tiny-invariant';

export function seedHotMigrationJournal(path: string, change: 'insert' | 'delete'): void {
  const child = Bun.spawnSync([
    process.execPath,
    '-e',
    `
      import { Database } from 'bun:sqlite';
      const [path, change] = process.argv.slice(1);
      const db = new Database(path, { create: false });
      db.run('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA cache_size = 1; PRAGMA cache_spill = 1');
      db.run('BEGIN IMMEDIATE');
      if (change === 'insert') {
        db.run("INSERT INTO kysely_migration VALUES ('999_from_a_newer_impd', '2030-01-01T00:00:00.000Z')");
      } else {
        db.run("DELETE FROM kysely_migration WHERE name = '999_from_a_newer_impd'");
      }
      db.run("UPDATE kysely_migration SET timestamp = randomblob(1048576) WHERE name = '001_create_initial_schema'");
      process.kill(process.pid, 'SIGKILL');
    `,
    path,
    change,
  ]);

  invariant(child.signalCode === 'SIGKILL', child.stderr.toString());
  invariant(readFileSync(`${path}-journal`).subarray(0, 8).toString('hex') === 'd9d505f920a163d7');
}
