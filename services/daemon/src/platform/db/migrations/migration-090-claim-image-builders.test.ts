import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { durableMigrations } from '@impz/durable';
import { createTempDir } from '@zgeoff/testing/fs';
import { Migrator } from 'kysely/migration';
import * as z from 'zod';
import { openHostDatabase } from '../../../impd/open-host-database';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import type { ImpQueries } from '../open-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

function setupTest() {
  const directory = createTempDir('imp-090-');
  const path = join(directory.path, 'imp.sqlite');
  const db = createUnmigratedDatabase(path);

  return {
    db,
    path,
    directPath: join(directory.path, 'direct.sqlite'),
    migrate: () => runMigrations(db, REGISTERED_MIGRATIONS),

    // the database that v9.0.0-rc.16 leaves
    migrateToReleased: async () => {
      await runMigrationsTo(db, '081_retain_handovers', REGISTERED_MIGRATIONS);

      const durable = new Migrator({
        db,
        provider: { getMigrations: () => Promise.resolve(durableMigrations) },
        migrationTableName: 'kysely_migration_durable',
        migrationLockTableName: 'kysely_migration_durable_lock',
      });

      const result = await durable.migrateToLatest();

      expect(result.error).toBeUndefined();
    },
    readTables: async () => {
      const entries = await runSql(db, 'SELECT type, name, sql FROM sqlite_schema ORDER BY name');

      const schema = z
        .array(z.object({ type: z.string(), name: z.string(), sql: z.string().nullable() }))
        .parse(entries);

      const rows: Record<string, unknown[]> = {};

      for (const table of schema.filter((entry) => entry.type === 'table')) {
        rows[table.name] = await runSql(db, `SELECT * FROM "${table.name}"`);
      }

      return { schema, rows };
    },
    writeImps: (values: string) =>
      runSql(
        db,
        `INSERT INTO imps (id, name, project, state, kind, move_state, move_ticket_id, slot, ip,
           vcpus, memory_mib, created_at, last_active_at)
         VALUES ${values}`,
      ),
    writeSend: (id: string, phase: string, doneAt: number | null) =>
      runSql(
        db,
        `INSERT INTO move_send_tickets (id, secret_sha256, imp_id, imp_name, peer_issuer, set_name,
           phase, issued_at, expires_at, done_at)
         VALUES (?, 'hash-' || ?, 'i_web', 'web', 'host:b', 'move/' || ?, ?, 1, 2, ?)`,
        [id, id, id, phase, doneAt],
      ),
    writeReceive: (id: string, impID: string | null, committedAt: number | null) =>
      runSql(
        db,
        `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, imp_id,
           kind, committed_at)
         VALUES (?, 'hash-' || ?, 'inbound', 1, 1, 2, ?, 'set', ?)`,
        [id, id, impID, committedAt],
      ),
    writeOperation: (id: string, kind: string, state: string, ticketId: string | null) =>
      runSql(
        db,
        `INSERT INTO operations (id, kind, target_id, principal, params, state,
           cancel_requested, revision, created_at)
         VALUES (?, ?, 'i_web', 'impd', json_object('ticketId', ?), ?, 0, 0, 1)`,
        [id, kind, ticketId, state],
      ),
    readClaims: (connection: ImpQueries = db) =>
      runSql(
        connection,
        `SELECT id, claim_feature, claim_key AS owner_key, claim_owner_may, claim_hidden,
           claim_refusal
         FROM imps ORDER BY id`,
      ),
    readVersion: () => runSql(db, 'SELECT max(name) AS name FROM kysely_migration'),
  };
}

test('it claims each image builder and no other imp', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(
    `('i_build', 'imp-build-a', NULL, 'running', 'builder', NULL, NULL, 1, '10.66.0.2', 1, 256, 1, 1),
     ('i_shop', 'web', 'shop', 'sleeping', 'user', NULL, NULL, 2, '10.66.0.3', 1, 256, 1, 1)`,
  );

  await ctx.migrate();

  const claims = await ctx.readClaims();

  expect(claims).toStrictEqual([
    {
      id: 'i_build',
      claim_feature: 'images',
      owner_key: 'builder/i_build',
      claim_owner_may: 'run',
      claim_hidden: 1,
      claim_refusal: JSON.stringify({
        kind: 'refused',
        code: 'PRECONDITION_FAILED',
        message:
          'imp-build-a is an image builder that impd made for one build; only remove reaches it',
      }),
    },
    {
      id: 'i_shop',
      claim_feature: null,
      owner_key: null,
      claim_owner_may: null,
      claim_hidden: null,
      claim_refusal: null,
    },
  ]);
});

test('it upgrades a host whose moves have all settled, and keeps their records', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(
    `('i_web', 'web', NULL, 'stopped', 'user', NULL, NULL, 1, '10.66.0.2', 1, 256, 1, 1),
     ('i_here', 'inbound', NULL, 'running', 'user', NULL, 't_here', 2, '10.66.0.3', 1, 256, 1, 1)`,
  );

  await ctx.writeSend('t_aborted', 'open', null);
  await ctx.writeSend('t_done', 'committed', 5);
  await ctx.writeSend('t_removed', 'committed', null);

  await runSql(
    ctx.db,
    "INSERT INTO move_send_outcomes VALUES ('t_aborted', 'aborted', 3), ('t_done', 'moved', 4), ('t_removed', 'moved', 4)",
  );

  await ctx.writeReceive('t_here', 'i_here', 6);
  await ctx.writeReceive('t_dead', null, null);

  await runSql(ctx.db, "UPDATE move_tickets SET stream_used_at = 2 WHERE id = 't_dead'");

  await ctx.writeOperation('o_dead', 'move-receive', 'failed', 't_dead');
  await ctx.writeReceive('t_unread', null, null);
  await ctx.writeOperation('o_started', 'move-start', 'succeeded', null);
  await ctx.writeOperation('o_undone', 'move-start', 'failed', null);

  const before = await ctx.readTables();

  await ctx.migrate();

  const after = await ctx.readTables();
  const imps = await runSql(ctx.db, 'SELECT id, state, claim_feature FROM imps ORDER BY id');

  expect({
    imps,
    sends: after.rows['move_send_tickets'],
    outcomes: after.rows['move_send_outcomes'],
    receives: after.rows['move_tickets'],
    handovers: after.rows['move_handovers'],
    operations: after.rows['operations'],
  }).toStrictEqual({
    imps: [
      { id: 'i_here', state: 'running', claim_feature: null },
      { id: 'i_web', state: 'stopped', claim_feature: null },
    ],
    sends: before.rows['move_send_tickets'],
    outcomes: before.rows['move_send_outcomes'],
    receives: before.rows['move_tickets'],
    handovers: before.rows['move_handovers'],
    operations: before.rows['operations'],
  });
});

test.each([
  {
    move: 'an imp on its way out',
    writeMove: (ctx: ReturnType<typeof setupTest>) =>
      ctx.writeImps(
        "('i_web', 'web', 'shop', 'stopped', 'user', 'sending', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
      ),
    problem:
      'imp shop/web (i_web) is moving to another host: wait until it has moved, or run impz move shop/web <host> --abort',
  },
  {
    move: 'a handed-over imp that the other host has not confirmed',
    writeMove: async (ctx: ReturnType<typeof setupTest>) => {
      await ctx.writeImps(
        "('i_web', 'web', 'shop', 'stopped', 'user', 'moved', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
      );

      await ctx.writeSend('t_web', 'committed', null);

      await runSql(ctx.db, "INSERT INTO move_send_outcomes VALUES ('t_web', 'moved', 3)");
    },
    problem:
      'imp shop/web (i_web) has moved, and the other host has not confirmed it yet (ticket t_web): keep both hosts up until this copy is gone',
  },
  {
    move: 'a moved mark beside only a finished ticket of the same imp',
    writeMove: async (ctx: ReturnType<typeof setupTest>) => {
      await ctx.writeImps(
        "('i_web', 'web', 'shop', 'stopped', 'user', 'moved', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
      );

      await ctx.writeSend('t_old', 'committed', 4);

      await runSql(ctx.db, "INSERT INTO move_send_outcomes VALUES ('t_old', 'moved', 3)");
    },
    problem:
      'imp shop/web (i_web) is marked as moved and no ticket says where: look for it on your other hosts, run impz move shop/web <host> --abort, then impz remove shop/web if another host has it',
  },
  {
    move: 'a staged imp',
    writeMove: (ctx: ReturnType<typeof setupTest>) =>
      ctx.writeImps(
        "('i_web', 'web', 'shop', 'stopped', 'user', 'receiving', 't_gone', 1, '10.66.0.2', 1, 256, 1, 1)",
      ),
    problem:
      'imp shop/web (i_web) is arriving from another host: wait until it arrives or is removed',
  },
  {
    move: 'an offer whose imp has no mark',
    writeMove: (ctx: ReturnType<typeof setupTest>) => ctx.writeSend('t_web', 'open', null),
    problem:
      'ticket t_web still offers imp web (i_web) to another host: wait up to a day for the offer to end',
  },
  {
    move: 'a receive that is still fetching',
    writeMove: async (ctx: ReturnType<typeof setupTest>) => {
      await ctx.writeReceive('t_in', null, null);

      await runSql(ctx.db, "UPDATE move_tickets SET stream_used_at = 2 WHERE id = 't_in'");

      await ctx.writeOperation('o_in', 'move-receive', 'running', 't_in');
    },
    problem:
      'ticket t_in waits for imp inbound from another host: wait until it arrives or the ticket ends',
  },
  {
    move: 'a receive that has yet to read its set',
    writeMove: async (ctx: ReturnType<typeof setupTest>) => {
      await ctx.writeReceive('t_in', null, null);

      await runSql(ctx.db, 'UPDATE move_tickets SET stream_by = ?', [Date.now() + 60_000]);
    },
    problem:
      'ticket t_in waits for imp inbound from another host: wait until it arrives or the ticket ends',
  },
  {
    move: 'an imp with a mark that no release writes',
    writeMove: (ctx: ReturnType<typeof setupTest>) =>
      ctx.writeImps(
        "('i_web', 'web', 'shop', 'stopped', 'user', 'lost', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
      ),
    problem:
      'imp shop/web (i_web) has the move mark "lost", which impd never writes: restore a database copy from before the mark',
  },
  {
    move: 'a start that has not marked its imp',
    writeMove: (ctx: ReturnType<typeof setupTest>) =>
      ctx.writeOperation('o_start', 'move-start', 'running', null),
    problem: 'operation o_start is starting to move imp i_web: wait until it ends',
  },
])('it refuses $move, names it and leaves the released database as it was', async (row) => {
  const ctx = setupTest();

  await ctx.migrateToReleased();
  await row.writeMove(ctx);

  const before = await ctx.readTables();

  await expect(ctx.migrate()).rejects.toThrowWithMessage(
    Error,
    `cannot upgrade this host while a move is open. Run impd v9.0.0-rc.16 on it again, settle each of these, then upgrade: ${row.problem}`,
  );

  const after = await ctx.readTables();

  expect(after).toStrictEqual(before);
});

test('it names every open move at once, and each move once', async () => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  await ctx.writeImps(
    `('i_in', 'inbound', NULL, 'stopped', 'user', 'receiving', 't_in', 1, '10.66.0.2', 1, 256, 1, 1),
     ('i_web', 'web', NULL, 'stopped', 'user', 'sending', NULL, 2, '10.66.0.3', 1, 256, 1, 1)`,
  );

  await ctx.writeSend('t_web', 'open', null);
  await ctx.writeReceive('t_in', 'i_in', null);
  await ctx.writeOperation('o_start', 'move-start', 'running', null);

  await expect(ctx.migrate()).rejects.toThrowWithMessage(
    Error,
    'cannot upgrade this host while a move is open. Run impd v9.0.0-rc.16 on it again, settle each of these, then upgrade: imp inbound (i_in) is arriving from another host: wait until it arrives or is removed; imp web (i_web) is moving to another host: wait until it has moved, or run impz move web <host> --abort',
  );
});

test('it refuses the mark that migration 078 leaves', async () => {
  const ctx = setupTest();

  await runMigrationsTo(ctx.db, '077_add_trusted_host_grants', REGISTERED_MIGRATIONS);

  await ctx.writeImps(
    "('i_web', 'web', NULL, 'stopped', 'user', 'sending', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
  );

  await runSql(
    ctx.db,
    "INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted) VALUES ('i_web', 1, 1, 'sent', 0)",
  );

  await ctx.migrateToReleased();

  await expect(ctx.migrate()).rejects.toThrow(
    'imp web (i_web) is marked as moved and no ticket says where',
  );
});

test('it upgrades a host once the owner has aborted the move that migration 078 marked', async () => {
  const ctx = setupTest();

  await runMigrationsTo(ctx.db, '077_add_trusted_host_grants', REGISTERED_MIGRATIONS);

  await ctx.writeImps(
    "('i_web', 'web', NULL, 'stopped', 'user', 'sending', NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
  );

  await runSql(
    ctx.db,
    "INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted) VALUES ('i_web', 1, 1, 'sent', 0)",
  );

  await ctx.migrateToReleased();

  await runSql(ctx.db, "UPDATE imps SET move_state = NULL WHERE id = 'i_web'");

  await ctx.migrate();

  const version = await ctx.readVersion();

  expect(version).toStrictEqual([{ name: '090_claim_image_builders' }]);
});

test.each([
  { cut: 'marker', owner: null, version: '089_add_guest_services' },
  { cut: 'commit', owner: 'builder/i_build', version: '090_claim_image_builders' },
])('it matches an uninterrupted upgrade after the worker exits on the $cut reply', async (row) => {
  const ctx = setupTest();

  await ctx.migrateToReleased();

  const previous = Object.fromEntries(
    Object.entries(REGISTERED_MIGRATIONS).filter(([name]) => name < '090_claim_image_builders'),
  );

  await runMigrations(ctx.db, previous);

  await ctx.writeImps(
    "('i_build', 'imp-build-a', NULL, 'running', 'builder', NULL, NULL, 1, '10.66.0.2', 1, 256, 1, 1)",
  );

  await runSql(ctx.db, 'VACUUM INTO ?', [ctx.directPath]);

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  const child = Bun.spawnSync(
    [process.execPath, fixture, ctx.path, row.cut, '090_claim_image_builders', 'registered'],
    { timeout: 3000 },
  );

  const claims = await ctx.readClaims();
  const version = await ctx.readVersion();

  expect({
    exit: child.exitCode,
    notice: child.stdout.toString().trim(),
    error: child.stderr.toString(),
    claims,
    version,
  }).toStrictEqual({
    exit: 1,
    notice: `worker exited after ${row.cut}`,
    error: '',
    claims: [expect.objectContaining({ id: 'i_build', owner_key: row.owner })],
    version: [{ name: row.version }],
  });

  const direct = await openHostDatabase(ctx.directPath, Date.now);

  onTestFinished(() => direct.destroy());

  const restarted = await openHostDatabase(ctx.path, Date.now);

  onTestFinished(() => restarted.destroy());

  const resumed = await ctx.readClaims(restarted);
  const uninterrupted = await ctx.readClaims(direct);

  expect(resumed).toStrictEqual(uninterrupted);
});
