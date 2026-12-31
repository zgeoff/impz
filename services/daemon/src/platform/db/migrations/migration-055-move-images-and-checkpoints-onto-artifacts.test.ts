import { expect, test } from 'bun:test';
import { sql } from 'kysely';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runMigrationsTo } from '../run-migrations';

async function setupTest() {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '054_add_artifact_seal_state');

  const insertImage = (
    row: Readonly<{
      id: string;
      name: string;
      digest: string;
      createdAt: number;
      source?: string;
      sourceImp?: string | null;
      pinned?: number;
      receivedDigest?: string | null;
      sizeBytes?: number;
      lastUsedAt?: number;
    }>,
  ) =>
    sql`
      INSERT INTO images
        (id, name, ref, digest, size_bytes, created_at, source, source_imp, last_used_at, pinned,
         received_digest, arch)
      VALUES
        (${row.id}, ${row.name}, ${`ref-${row.name}`}, ${row.digest}, ${row.sizeBytes ?? 100},
         ${row.createdAt}, ${row.source ?? 'oci'}, ${row.sourceImp ?? null},
         ${row.lastUsedAt ?? 0}, ${row.pinned ?? 0}, ${row.receivedDigest ?? null}, 'x86_64')
    `.execute(db);

  const insertImp = (id: string, imageId: string, imageDigest: string) =>
    sql`
      INSERT INTO imps
        (id, name, image_id, state, vcpus, memory_mib, slot, ip, created_at, last_active_at,
         image_digest)
      VALUES
        (${id}, ${`imp-${id}`}, ${imageId}, 'running', 1, 256, ${Math.floor(Math.random() * 1e6)},
         ${`10.0.0.${String(Math.floor(Math.random() * 1e6))}`}, 1, 1, ${imageDigest})
    `.execute(db);

  const read = async (query: ReturnType<typeof sql>) => {
    const result = await query.execute(db);

    return result.rows;
  };

  return { db, insertImage, insertImp, read };
}

test('it makes one image artifact of names that share a digest, with the oldest row id', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({
    id: 'img-newer',
    name: 'second',
    digest: 'sha256:aaaa',
    createdAt: 20,
    sizeBytes: 50,
    lastUsedAt: 90,
    receivedDigest: 'sha256:recv',
  });

  await ctx.insertImage({
    id: 'img-older',
    name: 'first',
    digest: 'sha256:aaaa',
    createdAt: 10,
    sizeBytes: 70,
    lastUsedAt: 30,
    sourceImp: 'origin-imp',
  });

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const artifacts = await ctx.read(sql`
    SELECT id, kind, origin_imp_id, storage_key, source_digest, state, parts, meta, size_bytes,
      created_at, last_used_at, seal_deferred
    FROM artifacts
  `);

  const tags = await ctx.read(sql`
    SELECT scope, name, artifact_id, alias_of, ref, created_at FROM artifact_tags ORDER BY name
  `);

  expect([artifacts, tags]).toStrictEqual([
    [
      {
        id: 'img-older',
        kind: 'image',
        origin_imp_id: 'origin-imp',
        storage_key: 'sha256:aaaa',
        source_digest: 'sha256:aaaa',
        state: 'ready',
        parts: '["disk"]',
        meta: '{"ref":"ref-first","source":"oci","arch":"x86_64","receivedDigest":"sha256:recv"}',
        size_bytes: 70,
        created_at: 10,
        last_used_at: 90,
        seal_deferred: 1,
      },
    ],
    [
      {
        scope: 'images',
        name: 'first',
        artifact_id: 'img-older',
        alias_of: null,
        ref: 'ref-first',
        created_at: 10,
      },
      {
        scope: 'images',
        name: 'second',
        artifact_id: 'img-older',
        alias_of: null,
        ref: 'ref-second',
        created_at: 20,
      },
    ],
  ]);
});

test('it makes a template artifact of each imp-sourced row, an alias tag of each alias and a pin holder', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({
    id: 'tpl-1',
    name: 'mine',
    digest: 'imp-0001',
    createdAt: 5,
    source: 'imp',
    sourceImp: 'src',
    pinned: 1,
  });

  await sql`
    INSERT INTO image_aliases (name, image_id, updated_at) VALUES ('latest', 'tpl-1', 1)
  `.execute(ctx.db);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const artifacts = await ctx.read(sql`SELECT id, kind, storage_key FROM artifacts`);
  const holders = await ctx.read(sql`SELECT artifact_id, holder FROM artifact_holders`);

  const alias = await ctx.read(sql`
    SELECT artifact_id, alias_of, ref, created_at FROM artifact_tags WHERE name = 'latest'
  `);

  expect([artifacts, holders, alias]).toStrictEqual([
    [{ id: 'tpl-1', kind: 'template', storage_key: 'imp-0001' }],
    [{ artifact_id: 'tpl-1', holder: 'pin:migrated' }],
    [{ artifact_id: 'tpl-1', alias_of: 'mine', ref: null, created_at: null }],
  ]);
});

test('it holds the artifact of an imp by the digest it was cloned from, and by the image row when the digest is empty', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({ id: 'img-row', name: 'base', digest: 'sha256:new', createdAt: 20 });
  await ctx.insertImp('a', 'img-row', 'sha256:old');
  await ctx.insertImp('b', 'img-row', 'sha256:new');
  await ctx.insertImp('c', 'img-row', '');

  await sql`
    INSERT INTO image_removals (digest, created_at) VALUES ('sha256:old', 3)
  `.execute(ctx.db);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const holders = await ctx.read(sql`
    SELECT a.storage_key, h.holder FROM artifact_holders h
    JOIN artifacts a ON a.id = h.artifact_id ORDER BY a.storage_key, h.holder
  `);

  const imps = await ctx.read(sql`
    SELECT id, image_name, image_artifact_id IS NOT NULL AS has_artifact, image_id
    FROM imps ORDER BY id
  `);

  expect([holders, imps]).toStrictEqual([
    [
      { storage_key: 'sha256:new', holder: 'imp:b' },
      { storage_key: 'sha256:new', holder: 'imp:c' },
      { storage_key: 'sha256:old', holder: 'imp:a' },
    ],
    [
      { id: 'a', image_name: 'base', has_artifact: 1, image_id: 'img-row' },
      { id: 'b', image_name: 'base', has_artifact: 1, image_id: 'img-row' },
      { id: 'c', image_name: 'base', has_artifact: 1, image_id: 'img-row' },
    ],
  ]);
});

test('it keeps a pending removal that imps use as a ready untagged artifact, and marks one that no imp uses removing', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({ id: 'img-row', name: 'base', digest: 'sha256:live', createdAt: 20 });
  await ctx.insertImp('a', 'img-row', 'sha256:used');

  await sql`
    INSERT INTO image_removals (digest, created_at)
    VALUES ('sha256:used', 3), ('sha256:idle', 4), ('sha256:live', 5)
  `.execute(ctx.db);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const rows = await ctx.read(sql`
    SELECT storage_key, kind, state,
      (SELECT count(*) FROM artifact_tags t WHERE t.artifact_id = artifacts.id) AS tags
    FROM artifacts ORDER BY storage_key
  `);

  expect(rows).toStrictEqual([
    { storage_key: 'sha256:idle', kind: 'image', state: 'removing', tags: 0 },
    { storage_key: 'sha256:live', kind: 'image', state: 'ready', tags: 1 },
    { storage_key: 'sha256:used', kind: 'image', state: 'ready', tags: 0 },
  ]);
});

test('it makes a checkpoint artifact with an imp holder and a label tag, and keeps the checkpoint rows of other tables', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({ id: 'img-row', name: 'base', digest: 'sha256:aaaa', createdAt: 1 });
  await ctx.insertImp('a', 'img-row', 'sha256:aaaa');

  await sql`
    INSERT INTO checkpoints (id, imp_id, label, created_at, size_bytes, disk_bytes)
    VALUES ('cp-one', 'a', 'before', 7, 4096, 1048576), ('cp-two', 'a', NULL, 8, NULL, 2097152)
  `.execute(ctx.db);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const artifacts = await ctx.read(sql`
    SELECT id, origin_imp_id, storage_key, meta, size_bytes, created_at FROM artifacts
    WHERE kind = 'checkpoint' ORDER BY id
  `);

  const holders = await ctx.read(sql`
    SELECT artifact_id, holder FROM artifact_holders WHERE artifact_id LIKE 'cp-%' ORDER BY 1
  `);

  const tags = await ctx.read(
    sql`SELECT scope, name, artifact_id FROM artifact_tags WHERE scope <> 'images'`,
  );

  expect([artifacts, holders, tags]).toStrictEqual([
    [
      {
        id: 'cp-one',
        origin_imp_id: 'a',
        storage_key: 'a/cp-one',
        meta: '{"diskBytes":1048576}',
        size_bytes: 4096,
        created_at: 7,
      },
      {
        id: 'cp-two',
        origin_imp_id: 'a',
        storage_key: 'a/cp-two',
        meta: '{"diskBytes":2097152}',
        size_bytes: 0,
        created_at: 8,
      },
    ],
    [
      { artifact_id: 'cp-one', holder: 'imp:a' },
      { artifact_id: 'cp-two', holder: 'imp:a' },
    ],
    [{ scope: 'imp:a', name: 'before', artifact_id: 'cp-one' }],
  ]);
});

test('it keeps every row that has a key to imps through the rebuild, and turns the keys back on', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({ id: 'img-row', name: 'base', digest: 'sha256:aaaa', createdAt: 1 });
  await ctx.insertImp('a', 'img-row', 'sha256:aaaa');

  await sql`
    INSERT INTO checkpoints (id, imp_id, label, created_at) VALUES ('cp-one', 'a', NULL, 7)
  `.execute(ctx.db);

  await sql`
    INSERT INTO slot_leases (slot, imp_id, lease_id, state, outside_ip, link, attachment)
    VALUES (1, 'a', 'lease', 'open', '1.1.1.1', 'link', 'att')
  `.execute(ctx.db);

  await sql`
    INSERT INTO imp_leases (imp_id, principal, label, display, created_at)
    VALUES ('a', 'p', 'l', 'd', 1)
  `.execute(ctx.db);

  await sql`
    INSERT INTO imp_cold_boots (imp_id, boot_id, cause, at) VALUES ('a', 'b1', 'wake', 1)
  `.execute(ctx.db);

  await sql`INSERT INTO broker_sessions (imp_id, generation, at) VALUES ('a', 'g', 1)`.execute(
    ctx.db,
  );

  await sql`INSERT INTO imp_legacy_vms (imp_id, pid) VALUES ('a', 5)`.execute(ctx.db);

  await sql`
    INSERT INTO secrets (name, kind, rules, created_at) VALUES ('token', 'bearer', '[]', 1)
  `.execute(ctx.db);

  await sql`INSERT INTO grants (imp_id, secret_name) VALUES ('a', 'token')`.execute(ctx.db);
  await sql`INSERT INTO networks (id, name, created_at) VALUES ('n1', 'net', 1)`.execute(ctx.db);
  await sql`INSERT INTO network_members (network_id, imp_id) VALUES ('n1', 'a')`.execute(ctx.db);

  const referencing = await ctx.read(sql`
    SELECT m.name AS name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table' AND f."table" = 'imps' ORDER BY m.name
  `);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const counts = await ctx.read(sql`
    SELECT
      (SELECT count(*) FROM imps) AS imps,
      (SELECT count(*) FROM checkpoints) AS checkpoints,
      (SELECT count(*) FROM slot_leases) AS slot_leases,
      (SELECT count(*) FROM imp_leases) AS imp_leases,
      (SELECT count(*) FROM imp_cold_boots) AS imp_cold_boots,
      (SELECT count(*) FROM broker_sessions) AS broker_sessions,
      (SELECT count(*) FROM imp_legacy_vms) AS imp_legacy_vms,
      (SELECT count(*) FROM grants) AS grants,
      (SELECT count(*) FROM network_members) AS network_members
  `);

  const keys = await ctx.read(sql`PRAGMA foreign_keys`);
  const violations = await ctx.read(sql`PRAGMA foreign_key_check`);

  expect([referencing, counts, keys, violations]).toStrictEqual([
    [
      { name: 'broker_sessions' },
      { name: 'checkpoints' },
      { name: 'grants' },
      { name: 'imp_cold_boots' },
      { name: 'imp_leases' },
      { name: 'imp_legacy_vms' },
      { name: 'network_members' },
    ],
    [
      {
        imps: 1,
        checkpoints: 1,
        slot_leases: 1,
        imp_leases: 1,
        imp_cold_boots: 1,
        broker_sessions: 1,
        imp_legacy_vms: 1,
        grants: 1,
        network_members: 1,
      },
    ],
    [{ foreign_keys: 1 }],
    [],
  ]);
});

test('it lets an imp insert with no image row', async () => {
  const ctx = await setupTest();

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  const inserted = sql`
    INSERT INTO imps
      (id, name, state, vcpus, memory_mib, slot, ip, created_at, last_active_at, image_artifact_id)
    VALUES ('a', 'a', 'running', 1, 256, 1, '10.0.0.1', 1, 1, 'img-new')
  `.execute(ctx.db);

  await expect(inserted).toResolve();
});

test('it still cascades the checkpoints of an imp that is deleted afterwards', async () => {
  const ctx = await setupTest();

  await ctx.insertImage({ id: 'img-row', name: 'base', digest: 'sha256:aaaa', createdAt: 1 });
  await ctx.insertImp('a', 'img-row', 'sha256:aaaa');

  await sql`
    INSERT INTO checkpoints (id, imp_id, label, created_at) VALUES ('cp-one', 'a', NULL, 7)
  `.execute(ctx.db);

  await runMigrationsTo(ctx.db, '055_move_images_and_checkpoints_onto_artifacts');

  await sql`DELETE FROM imps WHERE id = 'a'`.execute(ctx.db);

  const rows = await ctx.read(sql`SELECT id FROM checkpoints`);

  expect(rows).toStrictEqual([]);
});
