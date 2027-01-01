import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createUnmigratedDatabase } from '../test-utils/platform/create-unmigrated-database';
import { runReleasedMigrations } from '../test-utils/platform/run-released-migrations';
import { runSql } from '../test-utils/platform/run-sql';
import { seedOperation } from '../test-utils/platform/seed-operation';
import { requireCompatibleHostDatabase } from './open-host-database';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-dropped-work-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const dataDir = join(directory, 'data');

  await mkdir(dataDir);

  return {
    dataDir,
    path: join(dataDir, 'imp.sqlite'),
    source: join(directory, 'source.sqlite'),
  };
}

test.each([
  { journal: 'a WAL', kind: 'imp.create' },
  { journal: 'no WAL', kind: 'imp.create' },
  { journal: 'a WAL', kind: 'vm.fork-memory' },
] as const)(
  'it refuses a released database with $journal and an open $kind, names its imp and leaves the files as they were',
  async (row) => {
    const ctx = await setupTest();

    const db = createUnmigratedDatabase(ctx.source);

    await runReleasedMigrations(db);

    const imp = { id: Bun.randomUUIDv7() };

    await runSql(
      db,
      `INSERT INTO imps (id, name, state, kind, slot, ip, vcpus, memory_mib, created_at, last_active_at)
       VALUES (?, 'web', 'creating', 'user', 1, '10.66.0.2', 1, 256, 1, 1)`,
      [imp.id],
    );

    const id = await seedOperation(db, {
      kind: row.kind,
      params: {},
      targetId: imp.id,
      state: 'queued',
      nowMs: 1000,
    });

    if (row.journal === 'no WAL') {
      db.sqlite.run('PRAGMA wal_checkpoint(TRUNCATE)');
    } else {
      await copyFile(`${ctx.source}-wal`, `${ctx.path}-wal`);
    }

    await copyFile(ctx.source, ctx.path);

    await db.destroy();

    const readFiles = () =>
      readdirSync(ctx.dataDir)
        .toSorted()
        .map((name) => ({ name, bytes: readFileSync(join(ctx.dataDir, name)) }));

    const before = readFiles();

    await expect(requireCompatibleHostDatabase(ctx.path, { runCommand })).rejects.toThrow(
      `cannot upgrade this host while it has work that this impd can't finish. Run the release it ran before, settle each of these, then upgrade: imp web (${imp.id}) has the open ${row.kind} ${id}: let it finish, or remove the imp when it is parked`,
    );

    expect(readFiles()).toStrictEqual(before);
  },
);

test('it takes a released database whose creates have ended', async () => {
  const ctx = await setupTest();

  const db = createUnmigratedDatabase(ctx.path);

  await runReleasedMigrations(db);

  await seedOperation(db, {
    kind: 'imp.create',
    params: {},
    targetId: null,
    state: 'ended',
    nowMs: 1000,
  });

  await db.destroy();

  await expect(requireCompatibleHostDatabase(ctx.path, { runCommand })).resolves.toBeUndefined();
});
