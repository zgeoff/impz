import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { removeLogID, writeInterruptedOperations } from '@impz/durable';
import { buildSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely, sql } from 'kysely';
import * as z from 'zod';
import { ImpdError } from '../errors/impd-error';
import type { DiskRoom } from '../process/disk-room';
import type { DB } from './db';
import type { ImpQueries } from './open-database';

export interface DatabaseCopyFile {
  readonly path: string;
  readonly sizeBytes: number;

  readonly lastMigration: string;
  readonly createdAt: Date;

  readonly integrity: string;
}

// VACUUM INTO copies in one read transaction, so the copy is whole whatever
// writes run meanwhile; its target must be absent or empty.
/* @internal */
export async function writeConsistentCopy(db: ImpQueries, path: string): Promise<void> {
  await sql`VACUUM INTO ${path}`.execute(db);

  await removeCopyLogID(path);
}

const COPY_SIDECARS = ['', '-journal', '-wal', '-shm'] as const;

// The suffix of the file that a scrubbed copy is built in before it takes its place
const PARTIAL_SUFFIX = '.partial';

// removes the files a crash can leave beside a copy that was being scrubbed
export function removePartialCopy(path: string): void {
  for (const sidecar of COPY_SIDECARS) {
    rmSync(`${path}${PARTIAL_SUFFIX}${sidecar}`, { force: true });
  }
}

// Removes each copy that a crash cut short in the database copies folder: the folder is kept, and
// a partial copy there still holds the ticket secrets that the scrub had not cleared.
export function removePartialDatabaseCopies(dataDir: string): void {
  const directory = join(dataDir, 'db-copies');

  if (!existsSync(directory)) {
    return;
  }

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.includes(PARTIAL_SUFFIX)) {
      rmSync(join(directory, entry.name), { force: true });
    }
  }
}

interface ScrubbedCopyOptions {
  readonly now: () => number;

  // no row of these tables reaches the copy
  readonly privateTables: readonly (keyof DB)[];
}

// For a copy that is kept or sent away: no ticket secret and no private row reaches it, and its open
// operations have failed, because an impd that opened it would finish them over what happened since.
// It takes its place only once it is scrubbed and vacuumed.
export async function writeScrubbedCopy(
  db: ImpQueries,
  path: string,
  options: ScrubbedCopyOptions,
): Promise<void> {
  const partial = `${path}${PARTIAL_SUFFIX}`;

  removePartialCopy(path);

  await writeConsistentCopy(db, partial);
  await writeCopyInterruptions(partial, options.now());

  const copy = new Database(partial);

  try {
    copy.run('PRAGMA secure_delete = ON');

    // other tables can point at a private row
    copy.run('PRAGMA foreign_keys = ON');

    for (const table of options.privateTables) {
      copy.run(`DELETE FROM "${table}"`);
    }

    copy.run('VACUUM');
  } finally {
    copy.close();
  }

  chmodSync(partial, 0o600);
  rmSync(path, { force: true });
  renameSync(partial, path);
  removePartialCopy(path);
}

export interface WriteDatabaseCopyOptions extends ScrubbedCopyOptions {
  readonly diskBudget: DiskRoom;
  readonly dataDir: string;
  readonly name: string;
}

export async function writeDatabaseCopy(
  db: ImpQueries,
  options: WriteDatabaseCopyOptions,
): Promise<DatabaseCopyFile> {
  const dataDir = options.dataDir;
  const name = options.name;
  const path = buildDatabaseCopyPath(dataDir, name);
  const directory = join(dataDir, 'db-copies');

  mkdirSync(directory, { recursive: true, mode: 0o700 });

  // mkdirSync leaves a directory that was there as it was
  chmodSync(directory, 0o700);

  const sizeBytes = await readDatabaseBytes(db);

  return options.diskBudget.withRoom(sizeBytes, async () => {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new ImpdError('CONFLICT', {
          message: `database-copy ${name} already exists`,
          data: { kind: 'database-copy', name },
        });
      }

      throw error;
    }

    try {
      await writeScrubbedCopy(db, path, options);

      const digest = createHash('sha256');

      for await (const chunk of Bun.file(path).stream()) {
        digest.update(chunk);
      }

      const receipts = join(dataDir, 'db', 'receipts');

      mkdirSync(receipts, { recursive: true, mode: 0o700 });

      const receipt = join(receipts, digest.digest('hex'));

      closeSync(openSync(receipt, 'a', 0o600));

      return {
        path,
        sizeBytes: statSync(path).size,
        ...readCopyFacts(path),
        createdAt: new Date(options.now()),
      };
    } catch (error) {
      rmSync(path, { force: true });
      removePartialCopy(path);
      throw error;
    }
  });
}

// Each open of a restored copy gives its log a new ID, so a reader's cursor from before gets a reset.
async function removeCopyLogID(path: string): Promise<void> {
  const copy = new Kysely<DB>({ dialect: buildSQLiteDialect(new Database(path)) });

  try {
    const hasEventLog = await probeEventLogTable(copy);

    // a copy of a database from before the event log gets its log ID when it first migrates
    if (hasEventLog) {
      await removeLogID(copy);
    }
  } finally {
    await copy.destroy();
  }
}

async function probeEventLogTable(copy: Kysely<DB>): Promise<boolean> {
  const tables = await sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_log'
  `.execute(copy);

  return tables.rows.length > 0;
}

function buildDatabaseCopyPath(dataDir: string, name: string): string {
  return join(dataDir, 'db-copies', `${name}.sqlite`);
}

const SizeRowSchema = z.object({ bytes: z.int().nonnegative() });

export async function readDatabaseBytes(db: ImpQueries): Promise<number> {
  const result =
    await sql`SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()`.execute(
      db,
    );

  return SizeRowSchema.parse(result.rows[0]).bytes;
}

const MigrationRowSchema = z.object({ name: z.string() });
const IntegrityRowSchema = z.object({ integrity_check: z.string() });

function readCopyFacts(path: string): Pick<DatabaseCopyFile, 'lastMigration' | 'integrity'> {
  const copy = new Database(path, { readonly: true });

  try {
    const row = copy.query('SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1').get();
    const check = copy.query('PRAGMA integrity_check').get();

    return {
      lastMigration: MigrationRowSchema.parse(row).name,
      integrity: IntegrityRowSchema.parse(check).integrity_check,
    };
  } finally {
    copy.close();
  }
}

async function writeCopyInterruptions(path: string, now: number): Promise<void> {
  const copy = new Kysely<DB>({ dialect: buildSQLiteDialect(new Database(path)) });

  try {
    await writeInterruptedOperations(copy, {
      message: 'the database was copied while this ran',
      now,
    });
  } finally {
    await copy.destroy();
  }
}
