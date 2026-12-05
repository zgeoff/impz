import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import * as z from 'zod';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '055_move_images_and_checkpoints_onto_artifacts');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at, arch)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1, 'x86_64')
  `.execute(db);

  const insertImp = (
    row: Readonly<{ slot: number; sleptAt: number | null; spentAt: number | null }>,
  ) =>
    sql`
      INSERT INTO imps
        (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at,
         last_active_at, slept_at, spent_memory_at)
      VALUES
        (${`imp-${String(row.slot)}`}, ${`dev-${String(row.slot)}`}, 'img-old', 'sha256:aaaa',
         'sleeping', 1, 256, ${row.slot}, ${`10.66.0.${String(row.slot + 1)}`}, 1, 1,
         ${row.sleptAt}, ${row.spentAt})
    `.execute(db);

  const readImp = async (slot: number) => {
    const result = await sql`
      SELECT state, next_boot_cause FROM imps WHERE id = ${`imp-${String(slot)}`}
    `.execute(db);

    return z
      .object({ state: z.string(), next_boot_cause: z.string().nullable() })
      .parse(result.rows[0]);
  };

  return { db, insertImp, readImp };
}

test.each([
  {
    title: 'a stamp that a sleep of the same moment made',
    sleptAt: 1_000_000,
    spentAt: 999_950,
    expected: { state: 'stopped', next_boot_cause: 'wake_fallback' },
  },
  {
    title: 'a stamp from before a later sleep',
    sleptAt: 1_000_000,
    spentAt: 500_000,
    expected: { state: 'sleeping', next_boot_cause: null },
  },
  {
    title: 'no stamp',
    sleptAt: 1_000_000,
    spentAt: null,
    expected: { state: 'sleeping', next_boot_cause: null },
  },
])('it settles a sleeping imp with $title', async (row) => {
  const ctx = await setupTest();

  await ctx.insertImp({ slot: 1, sleptAt: row.sleptAt, spentAt: row.spentAt });

  await runMigrations(ctx.db);

  const imp = await ctx.readImp(1);

  expect(imp).toStrictEqual(row.expected);
});

test('it drops the spent memory column', async () => {
  const ctx = await setupTest();

  await runMigrations(ctx.db);

  const columns = await sql`
    SELECT name FROM pragma_table_info('imps') WHERE name = 'spent_memory_at'
  `.execute(ctx.db);

  expect(columns.rows).toStrictEqual([]);
});
