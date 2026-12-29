import { Database } from 'bun:sqlite';
import { buildSQLiteDialect } from '@zgeoff/kysely-bun-sqlite';
import { Kysely, sql } from 'kysely';
import type { Migration } from 'kysely/migration';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { runMigrations } from './run-migrations';

interface PartMigration {
  readonly part: string;
  readonly name: string;
  readonly migration: Migration;
}

interface TableOwner {
  readonly feature: string;
}

type MigrationScopes = ReadonlyMap<string, ReadonlySet<string>>;

export function buildPartMigrations(
  core: Readonly<Record<string, Migration>>,
  parts: readonly PartMigration[],
  owners: Readonly<Record<string, TableOwner>>,
  isReserved: (name: string) => boolean,
): Record<string, Migration> {
  for (const table of Object.keys(owners)) {
    invariant(!isReserved(table), `Part cannot own reserved table: ${table}`);
  }

  const numbers = new Set(Object.keys(core).map((name) => name.slice(0, 3)));
  const migrations = new Map<string, Migration>();

  const audit: { scopes?: Promise<MigrationScopes> } = {};

  for (const entry of parts) {
    const number = entry.name.slice(0, 3);

    invariant(!numbers.has(number), `Duplicate migration number: ${number} (${entry.part})`);

    numbers.add(number);

    migrations.set(entry.name, {
      async up(db) {
        const scopes = await (audit.scopes ??= readMigrationScopes(
          core,
          parts,
          owners,
          isReserved,
        ));

        const allowed = scopes.get(entry.name);

        invariant(allowed, `No schema scope for migration ${entry.name}`);

        const changed = await readMigrationChanges(db, entry);

        requireOwnedChanges(
          entry,
          [...changed.keys()].filter((table) => !allowed.has(table)),
        );
      },
    });
  }

  return Object.fromEntries(migrations);
}

async function readMigrationScopes(
  core: Readonly<Record<string, Migration>>,
  parts: readonly PartMigration[],
  owners: Readonly<Record<string, TableOwner>>,
  isReserved: (name: string) => boolean,
): Promise<MigrationScopes> {
  using sqlite = new Database();

  sqlite.run('PRAGMA foreign_keys = ON');

  const db = new Kysely({ dialect: buildSQLiteDialect(sqlite) });
  const historical = new Map<string, string>();
  const scopes = new Map<string, ReadonlySet<string>>();
  const audited = new Map<string, Migration>();

  for (const [name, migration] of Object.entries(core)) {
    audited.set(name, {
      async up(trx) {
        await migration.up(trx);

        if (historical.size > 0) {
          const schema = await readSchema(trx);

          for (const table of historical.keys()) {
            if (!schema.has(table)) {
              historical.delete(table);
            }
          }
        }
      },
    });
  }

  for (const entry of parts) {
    audited.set(entry.name, {
      async up(trx) {
        const allowed = new Set(
          Object.keys(owners).filter(
            (table) => (historical.get(table) ?? owners[table]?.feature) === entry.part,
          ),
        );

        for (const [table, owner] of historical) {
          if (owner === entry.part) {
            allowed.add(table);
          }
        }

        const changed = await readMigrationChanges(trx, entry);

        const foreign: string[] = [];

        for (const [table, change] of changed) {
          if (isReserved(table) || (change.existed && !allowed.has(table))) {
            foreign.push(table);
          } else if (change.exists) {
            allowed.add(table);
            historical.set(table, entry.part);
          } else {
            historical.delete(table);
          }
        }

        requireOwnedChanges(entry, foreign);

        scopes.set(entry.name, allowed);
      },
    });
  }

  try {
    await runMigrations(db, Object.fromEntries(audited));

    for (const [table, owner] of historical) {
      invariant(
        owners[table]?.feature === owner,
        `Wrong table owner after migrations: ${table} (${owner})`,
      );
    }

    return scopes;
  } finally {
    await db.destroy();
  }
}

const schemaEntries = z.array(
  z.object({
    tbl_name: z.string(),
    name: z.string(),
    type: z.string(),
    sql: z.string().nullable(),
  }),
);

async function readSchema(db: Kysely<unknown>) {
  const schema = await sql`
    SELECT tbl_name, name, type, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*'
    ORDER BY tbl_name, name, type
  `.execute(db);

  return Map.groupBy(schemaEntries.parse(schema.rows), (entry) => entry.tbl_name);
}

async function readMigrationChanges(db: Kysely<unknown>, entry: PartMigration) {
  const before = await readSchema(db);

  await entry.migration.up(db);

  const violations = await sql`PRAGMA foreign_key_check`.execute(db);

  if (violations.rows.length > 0) {
    throw new Error(
      `Migration ${entry.name} for ${entry.part} left ${violations.rows.length} foreign key violation(s)`,
    );
  }

  const after = await readSchema(db);

  const tables = new Set([...before.keys(), ...after.keys()]);

  return new Map(
    [...tables]
      .filter((table) => !Bun.deepEquals(before.get(table), after.get(table)))
      .map((table) => [table, { existed: before.has(table), exists: after.has(table) }]),
  );
}

function requireOwnedChanges(entry: PartMigration, foreign: readonly string[]): void {
  if (foreign.length > 0) {
    throw new Error(
      `Migration ${entry.name} for ${entry.part} changed schema outside its tables: ${foreign.join(', ')}`,
    );
  }
}
