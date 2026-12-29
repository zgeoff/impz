import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { readImageArtifact, readImageByName } from '../create-image';
import { runMigrationsTo } from '../run-migrations';

test('it upgrades migration 085 and reads legacy metadata without backfilling it', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '085_add_artifact_arrivals');

  await runSql(
    db,
    `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes,
        source_digest, meta, created_at, last_used_at)
     VALUES ('legacy', 'image', 'legacy-key', 'ready', '["disk"]', 10, 'sha256:legacy',
       '{"ref":"oci/legacy:v1","arch":"arm64"}', 1, 1)`,
  );

  await runSql(
    db,
    "INSERT INTO artifact_tags (scope, name, artifact_id) VALUES ('images', 'legacy', 'legacy')",
  );

  await runMigrationsTo(db, '086_add_image_file_metadata');

  const markers = await runSql(
    db,
    "SELECT name FROM kysely_migration WHERE name >= '085_add_artifact_arrivals' ORDER BY name",
  );

  const metadata = await db.selectFrom('image_file_metadata').select('files_id').execute();
  const byID = await readImageArtifact(db, 'legacy');
  const byName = await readImageByName(db, 'legacy');

  expect({ markers, metadata, ref: byID?.ref, arch: byName?.arch }).toStrictEqual({
    markers: [{ name: '085_add_artifact_arrivals' }, { name: '086_add_image_file_metadata' }],
    metadata: [],
    ref: 'oci/legacy:v1',
    arch: 'arm64',
  });
});
