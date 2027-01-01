import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { sql } from 'kysely';
import { openImpDatabase } from '../../core/events/open-imp-database';
import { isCoreTable } from '../../core/tables/open-table-catalog';
import { openHostDatabase } from '../../impd/open-host-database';
import { createUnmigratedDatabase } from '../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { buildPartMigrations } from './build-part-migrations';
import { CORE_MIGRATIONS, runMigrations, runMigrationsTo } from './run-migrations';

function setupTest() {
  const directory = createTempDir('imp-part-migrations-');
  const path = join(directory.path, 'imp.sqlite');
  const db = createUnmigratedDatabase(path);

  return { directory, path, db };
}

test('it runs part migrations in order through the database opener', async () => {
  const ctx = setupTest();

  const migrations = {
    ...CORE_MIGRATIONS,
    ...buildPartMigrations(
      CORE_MIGRATIONS,
      [
        {
          name: '901_name_fixtures',
          part: 'fixtures',
          migration: {
            async up(db) {
              await sql`ALTER TABLE fixture_rows ADD COLUMN label TEXT`.execute(db);
              await sql`UPDATE fixture_rows SET label = 'written after create'`.execute(db);
            },
          },
        },
        {
          name: '900_add_fixtures',
          part: 'fixtures',
          migration: {
            async up(db) {
              await sql`CREATE TABLE fixture_rows (id INTEGER PRIMARY KEY)`.execute(db);
              await sql`INSERT INTO fixture_rows VALUES (1)`.execute(db);
            },
          },
        },
      ],
      { fixture_rows: { feature: 'fixtures' } },
      isCoreTable,
    ),
  };

  const opened = await openImpDatabase(ctx.path, Date.now, undefined, migrations);

  onTestFinished(() => opened.destroy());

  const rows = await runSql(opened, 'SELECT * FROM fixture_rows');

  const history = await runSql(
    opened,
    "SELECT name FROM kysely_migration WHERE name >= '900' ORDER BY name",
  );

  expect({ rows, history }).toStrictEqual({
    rows: [{ id: 1, label: 'written after create' }],
    history: [{ name: '900_add_fixtures' }, { name: '901_name_fixtures' }],
  });

  await expect(openHostDatabase(ctx.path, Date.now, 'none')).rejects.toThrow(
    "the database is at migration 901_name_fixtures, newer than this impd's last",
  );

  const fresh = await openHostDatabase(join(ctx.directory.path, 'fresh.sqlite'), Date.now, 'none');

  onTestFinished(() => fresh.destroy());

  const absent = await runSql(fresh, "SELECT name FROM sqlite_schema WHERE name = 'fixture_rows'");

  expect(absent).toStrictEqual([]);
});

test('it rolls back a part migration that changes another owner’s schema', async () => {
  const ctx = setupTest();
  const previous = Object.keys(CORE_MIGRATIONS).toSorted().at(-1);
  const name = '900_wrong_owner';

  const migrations = {
    ...CORE_MIGRATIONS,
    ...buildPartMigrations(
      CORE_MIGRATIONS,
      [
        {
          name,
          part: 'orchard',
          migration: {
            async up(db) {
              await sql`CREATE TABLE fixture_rows (id INTEGER PRIMARY KEY)`.execute(db);
              await sql`ALTER TABLE imps ADD COLUMN foreign_field TEXT`.execute(db);
            },
          },
        },
      ],
      { fixture_rows: { feature: 'orchard' } },
      isCoreTable,
    ),
  };

  await runMigrations(ctx.db);

  const readSchema = () => runSql(ctx.db, 'SELECT name, sql FROM sqlite_schema ORDER BY name');

  const before = await readSchema();

  await expect(runMigrationsTo(ctx.db, name, migrations)).rejects.toThrow(
    'Migration 900_wrong_owner for orchard changed schema outside its tables: imps',
  );

  const after = await readSchema();
  const last = await runSql(ctx.db, 'SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1');

  expect({ after, last }).toStrictEqual({ after: before, last: [{ name: previous }] });
});

test.each([
  { action: 'rename', statement: 'ALTER TABLE apples RENAME TO pears', tables: ['pears'] },
  { action: 'drop', statement: 'DROP TABLE apples', tables: [] },
])('it replays a historical create before a part’s own $action', async (example) => {
  const ctx = setupTest();

  const starting = {
    name: '900_add_apples',
    part: 'orchard',
    migration: {
      async up(db: Parameters<typeof runMigrations>[0]) {
        await sql`CREATE TABLE apples (id INTEGER PRIMARY KEY)`.execute(db);
      },
    },
  };

  const previous = {
    ...CORE_MIGRATIONS,
    ...buildPartMigrations(
      CORE_MIGRATIONS,
      [starting],
      { apples: { feature: 'orchard' } },
      isCoreTable,
    ),
  };

  await runMigrationsTo(ctx.db, starting.name, previous);

  const final = '901_change_apples';
  const owners = Object.fromEntries(example.tables.map((table) => [table, { feature: 'orchard' }]));

  const migrations = {
    ...CORE_MIGRATIONS,
    ...buildPartMigrations(
      CORE_MIGRATIONS,
      [
        starting,
        {
          name: final,
          part: 'orchard',
          migration: {
            async up(db) {
              await sql.raw(example.statement).execute(db);
            },
          },
        },
      ],
      owners,
      isCoreTable,
    ),
  };

  await runMigrationsTo(ctx.db, final, migrations);

  const fresh = await openImpDatabase(':memory:', Date.now, undefined, migrations);

  onTestFinished(() => fresh.destroy());

  const query =
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('apples', 'pears')";

  const installed = await runSql(fresh, query);
  const upgraded = await runSql(ctx.db, query);

  const expected = example.tables.map((name) => ({ name }));

  expect({ installed, upgraded }).toStrictEqual({ installed: expected, upgraded: expected });
});

test('it refuses a declaration that claims a core table', () => {
  expect(() =>
    buildPartMigrations(CORE_MIGRATIONS, [], { imps: { feature: 'orchard' } }, isCoreTable),
  ).toThrow('Part cannot own reserved table: imps');
});

test('it rolls back a migration that resets deferral after inserting an orphan on an upgrade', async () => {
  const ctx = setupTest();

  await runMigrations(ctx.db);

  await runSql(
    ctx.db,
    `
    INSERT INTO imps (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('fixture', 'orchard', 'sleeping', 1, 256, 1, '10.66.0.2', 1, 1)
  `,
  );

  const name = '900_add_orphan';

  const parts = buildPartMigrations(
    CORE_MIGRATIONS,
    [
      {
        name,
        part: 'orchard',
        migration: {
          async up(db) {
            await sql`CREATE TABLE apples (imp_id TEXT REFERENCES imps(id))`.execute(db);
            await sql`PRAGMA defer_foreign_keys = ON`.execute(db);
            await sql`INSERT INTO apples SELECT 'absent-' || id FROM imps`.execute(db);
            await sql`PRAGMA defer_foreign_keys = OFF`.execute(db);
          },
        },
      },
    ],
    { apples: { feature: 'orchard' } },
    isCoreTable,
  );

  await expect(runMigrationsTo(ctx.db, name, { ...CORE_MIGRATIONS, ...parts })).rejects.toThrow(
    'Migration 900_add_orphan for orchard left 1 foreign key violation',
  );

  const tables = await runSql(ctx.db, "SELECT name FROM sqlite_schema WHERE name = 'apples'");

  const markers = await runSql(
    ctx.db,
    "SELECT name FROM kysely_migration WHERE name = '900_add_orphan'",
  );

  const violations = await runSql(ctx.db, 'PRAGMA foreign_key_check');

  expect({ tables, markers, violations }).toStrictEqual({
    tables: [],
    markers: [],
    violations: [],
  });
});
