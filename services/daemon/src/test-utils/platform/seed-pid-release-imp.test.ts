import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { sql } from 'kysely';
import { readImpById } from '../../platform/db/list-imps';
import { runMigrations, runMigrationsTo } from '../../platform/db/run-migrations';
import { createUnmigratedDatabase } from './create-unmigrated-database';
import { seedPidReleaseImp } from './seed-pid-release-imp';

test('it restores the 049 fixture and upgrades its running imp and PID', async () => {
  const directory = createTempDir('imp-pid-release-');
  const db = createUnmigratedDatabase(join(directory.path, 'imp.sqlite'));

  const readHistory = () =>
    sql`SELECT name, timestamp FROM kysely_migration ORDER BY name`.execute(db);

  await runMigrationsTo(db, '048_add_image_arch');

  await sql`
    INSERT INTO images (id, name, ref, digest, size_bytes, created_at)
    VALUES ('img-old', 'old', 'ubuntu:24.04', 'sha256:aaaa', 1024, 1)
  `.execute(db);

  await sql`
    INSERT INTO imps (id, name, image_id, image_digest, state, vcpus, memory_mib, slot, ip, created_at, last_active_at)
    VALUES ('imp-old', 'old', 'img-old', 'sha256:aaaa', 'running', 1, 256, 1, '10.66.0.2', 1, 1)
  `.execute(db);

  await runMigrationsTo(db, '049_add_imp_vm_id');

  const historical = await readHistory();

  await runMigrations(db);

  await sql`UPDATE imps SET vm_id = 'v_0123' WHERE id = 'imp-old'`.execute(db);

  await seedPidReleaseImp(db, { id: 'imp-old', pid: 4242 });

  const seeded = await sql`
    SELECT name, state, image_id, pid, vm_id FROM imps WHERE id = 'imp-old'
  `.execute(db);

  const rewound = await readHistory();

  const newerObjects = await sql`
    SELECT name FROM sqlite_schema
    WHERE name IN ('artifact_arrivals', 'image_file_metadata', 'saved_sessions', 'session_log_folders',
                   'backup_disk_revisions', 'backup_last_success', 'backup_imp_added', 'backup_disk_changed',
                   'ended_sessions', 'checkpoint_pins', 'egress_policies', 'owed_flushes',
                   'send_tickets', 'receive_tickets')
  `.execute(db);

  expect({
    imp: seeded.rows,
    history: rewound.rows,
    newerObjects: newerObjects.rows,
  }).toStrictEqual({
    imp: [{ name: 'old', state: 'running', image_id: 'img-old', pid: 4242, vm_id: null }],
    history: historical.rows,
    newerObjects: [],
  });

  await runMigrations(db);

  const columns = await sql`SELECT name FROM pragma_table_info('imps') WHERE name = 'pid'`.execute(
    db,
  );

  const read = await readImpById(db, 'imp-old');
  const legacy = await db.selectFrom('imp_legacy_vms').selectAll().execute();
  const arrivals = await db.selectFrom('artifact_arrivals').selectAll().execute();
  const revisions = await db.selectFrom('backup_disk_revisions').selectAll().execute();

  expect({
    hasPidColumn: columns.rows.length > 0,
    state: read?.state,
    vmId: read?.vmId,
    imageArtifactId: read?.imageArtifactId,
    legacy,
    arrivals,
    revisions,
  }).toStrictEqual({
    hasPidColumn: false,
    state: 'running',
    vmId: null,
    imageArtifactId: 'img-old',
    legacy: [{ imp_id: 'imp-old', pid: 4242 }],
    arrivals: [],
    revisions: [{ imp_id: 'imp-old', revision: 1 }],
  });
});
