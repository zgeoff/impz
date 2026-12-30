import { expect, onTestFinished, test } from 'bun:test';
import { join } from 'node:path';
import { durableMigrations } from '@impz/durable';
import { createTempDir } from '@zgeoff/testing/fs';
import { Migrator } from 'kysely/migration';
import { openHostDatabase } from '../../../impd/open-host-database';
import { REGISTERED_MIGRATIONS } from '../../../impd/registered-migrations';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { seedLegacyStagedMove } from '../../../test-utils/platform/seed-legacy-staged-move';
import type { ImpQueries } from '../open-database';
import { runMigrations, runMigrationsTo } from '../run-migrations';

interface RecordFixture {
  readonly phase: string;
  readonly doneAt: number | null;
  readonly hash: string;
}

async function setupTest(db = createUnmigratedDatabase()) {
  await runMigrationsTo(db, '089_add_guest_services', REGISTERED_MIGRATIONS);

  const durable = new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve(durableMigrations) },
    migrationTableName: 'kysely_migration_durable',
    migrationLockTableName: 'kysely_migration_durable_lock',
  });

  const result = await durable.migrateToLatest();

  expect(result.error).toBeUndefined();

  const writeRecordFixture = async (ticket: Readonly<RecordFixture>) => {
    await runSql(
      db,
      `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
       VALUES ('source','source','stopped',1,256,1,'10.66.0.2',1,1,'sending')`,
    );

    await runSql(
      db,
      `INSERT INTO operations
         (id,kind,target_id,principal,params,state,current_step,cancel_requested,revision,created_at,result)
       VALUES ('attempt','move-start','source','impd','{"impId":"source","issuer":"peer","requestId":"request"}',
               'running','record',0,0,3,'{"ticketId":"ticket","secretSha256":"new-hash","firstReadByMs":7}')`,
    );

    await runSql(
      db,
      `INSERT INTO operation_steps(operation_id,position,name,state,undo_record)
       VALUES ('attempt',0,'mark','succeeded','{}'), ('attempt',5,'record','running',NULL)`,
    );

    await runSql(
      db,
      `INSERT INTO move_send_tickets
         (id,secret_sha256,imp_id,imp_name,peer_issuer,set_name,phase,issued_at,expires_at,done_at)
       VALUES ('ticket',?,'source','source','peer','move/ticket',?,1,2,?)`,
      [ticket.hash, ticket.phase, ticket.doneAt],
    );
  };

  return {
    db,
    migrate: () => runMigrations(db, REGISTERED_MIGRATIONS),
    writeRecordFixture,
    readStagedMoveState: async (connection: ImpQueries = db) => ({
      imp: await runSql(connection, 'SELECT move_state, move_ticket_id, claim_key FROM imps'),
      ticket: await runSql(connection, 'SELECT * FROM move_tickets'),
      work: await runSql(connection, 'SELECT * FROM operations'),
      steps: await runSql(connection, 'SELECT * FROM operation_steps'),
      saved: await runSql(connection, 'SELECT * FROM saved_services'),
      pending: await runSql(connection, 'SELECT * FROM unsettled_addresses'),
      version: await runSql(
        connection,
        'SELECT name FROM kysely_migration ORDER BY name DESC LIMIT 1',
      ),
      violations: await runSql(connection, 'PRAGMA foreign_key_check'),
    }),
    readClaims: () =>
      runSql(
        db,
        'SELECT id, claim_feature, claim_key AS ownership, claim_owner_may, claim_hidden FROM imps ORDER BY id',
      ),
  };
}

test('it refuses competing open starts rather than binding the source to a guessed operation', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `
    INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
    VALUES ('source','source','stopped',1,256,1,'10.66.0.2',1,1,'sending')
  `,
  );

  await runSql(
    ctx.db,
    `
    INSERT INTO operations(id,kind,target_id,principal,params,state,current_step,cancel_requested,revision,created_at)
    VALUES ('one','move-start','source','impd','{"impId":"source"}','running','mark',0,0,1),
           ('two','move-start','source','impd','{"impId":"source"}','running','mark',0,0,2)
  `,
  );

  await runSql(
    ctx.db,
    `
    INSERT INTO operation_steps(operation_id,position,name,state,undo_record)
    VALUES ('one',0,'mark','running','{}'), ('two',0,'mark','running','{}')
  `,
  );

  const before = await ctx.readClaims();

  await expect(ctx.migrate()).rejects.toThrow(
    'Cannot convert the claim of imp source: ambiguous send ticket or start.',
  );

  const remaining = await ctx.readClaims();

  expect(remaining).toStrictEqual(before);
});

test('it ignores a retry interrupted before mark wrote its first undo record', async () => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture({ phase: 'open', doneAt: null, hash: 'new-hash' });

  await runSql(
    ctx.db,
    `INSERT INTO operations
       (id,kind,target_id,principal,params,state,current_step,cancel_requested,revision,created_at)
     VALUES ('retry','move-start','source','impd','{"impId":"source","issuer":"peer","requestId":"retry"}',
             'running','mark',0,0,4)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO operation_steps(operation_id,position,name,state)
     VALUES ('retry',0,'mark','running')`,
  );

  await ctx.migrate();

  const claims = await ctx.readClaims();

  expect(claims).toMatchObject([{ ownership: 'leaving/ticket' }]);
});

test('it refuses an undecided sender ticket whose source has no mark', async () => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture({ phase: 'open', doneAt: null, hash: 'new-hash' });

  await runSql(ctx.db, 'DELETE FROM operations');
  await runSql(ctx.db, 'UPDATE imps SET move_state = NULL');

  await expect(ctx.migrate()).rejects.toThrow(
    'Cannot convert send ticket ticket: imp source has no sending mark.',
  );

  const claims = await ctx.readClaims();

  expect(claims).toMatchObject([{ ownership: null }]);
});

test('it keeps a handed-over ticket whose source removal already committed', async () => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture({ phase: 'accepted', doneAt: null, hash: 'new-hash' });

  await runSql(ctx.db, "INSERT INTO move_send_outcomes VALUES ('ticket','moved',4)");
  await runSql(ctx.db, 'DELETE FROM operations');
  await runSql(ctx.db, 'DELETE FROM imps');

  await ctx.migrate();

  const history = await runSql(ctx.db, 'SELECT ticket_id, imp_id FROM move_handovers');
  const claims = await ctx.readClaims();

  expect({ history, claims }).toStrictEqual({
    history: [{ ticket_id: 'ticket', imp_id: 'source' }],
    claims: [],
  });
});

test('it distinguishes an uncertain stream send from a recorded set handover', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '077_add_trusted_host_grants');

  await runSql(
    db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
     VALUES ('old','old','stopped',1,256,1,'10.66.0.2',1,1,'sending')`,
  );

  await runSql(
    db,
    `INSERT INTO move_sends (imp_id, total_bytes, created_at, step, halted)
     VALUES ('old',1,1,'sent',0)`,
  );

  const ctx = await setupTest(db);

  await runSql(
    ctx.db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
     VALUES ('set','set','stopped',1,256,2,'10.66.0.3',1,1,'moved')`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO move_send_tickets
       (id,secret_sha256,imp_id,imp_name,peer_issuer,set_name,phase,issued_at,expires_at,done_at)
     VALUES ('finished','past-hash','old','old','past-peer','move/finished','committed',1,2,2),
            ('current','hash','set','set','peer','move/current','accepted',3,4,NULL)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO move_send_outcomes(ticket_id,outcome,at_ms)
     VALUES ('finished','moved',2), ('current','moved',4)`,
  );

  const readMarks = () =>
    runSql(ctx.db, 'SELECT id, move_state, move_ticket_id FROM imps ORDER BY id');

  const readHistory = () => runSql(ctx.db, 'SELECT * FROM move_handovers ORDER BY ticket_id');
  const before = { marks: await readMarks(), history: await readHistory() };

  await ctx.migrate();

  const claims = await ctx.readClaims();

  expect({
    claims,
    marksBefore: before.marks,
    marksAfter: await readMarks(),
    history: await readHistory(),
  }).toStrictEqual({
    marksBefore: [
      { id: 'old', move_state: 'moved', move_ticket_id: null },
      { id: 'set', move_state: 'moved', move_ticket_id: null },
    ],
    marksAfter: before.marks,
    history: before.history,
    claims: [
      {
        id: 'old',
        claim_feature: 'moves',
        ownership: 'uncertain/old',
        claim_owner_may: 'keep',
        claim_hidden: 1,
      },
      {
        id: 'set',
        claim_feature: 'moves',
        ownership: 'gone/current',
        claim_owner_may: 'remove',
        claim_hidden: 1,
      },
    ],
  });
});

test.each([
  {
    boundary: 'before recording',
    phase: 'committed',
    doneAt: 2,
    hash: 'old-hash',
    claim: 'starting-ticket/attempt/ticket',
  },
  {
    boundary: 'after recording',
    phase: 'open',
    doneAt: null,
    hash: 'new-hash',
    claim: 'leaving/ticket',
  },
])('it binds the start to the correct owner $boundary', async (scenario) => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture(scenario);

  const readWork = () => runSql(ctx.db, 'SELECT * FROM operations ORDER BY id');
  const readSteps = () => runSql(ctx.db, 'SELECT * FROM operation_steps ORDER BY position');
  const readTickets = () => runSql(ctx.db, 'SELECT * FROM move_send_tickets ORDER BY id');
  const before = { work: await readWork(), steps: await readSteps(), tickets: await readTickets() };

  await ctx.migrate();

  expect({
    claims: await ctx.readClaims(),
    work: await readWork(),
    steps: await readSteps(),
    tickets: await readTickets(),
  }).toStrictEqual({
    ...before,
    claims: [
      {
        id: 'source',
        claim_feature: 'moves',
        ownership: scenario.claim,
        claim_owner_may: 'keep',
        claim_hidden: 0,
      },
    ],
  });
});

test('it refuses an open ticket that does not match the start recording it', async () => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture({ phase: 'open', doneAt: null, hash: 'another-hash' });

  const before = await ctx.readClaims();

  await expect(ctx.migrate()).rejects.toThrow(
    'Cannot convert the claim of imp source: ticket ticket disagrees with move start attempt.',
  );

  const after = await ctx.readClaims();

  expect(after).toStrictEqual(before);
});

test('it assigns a sending mark to its durable start and a legacy stage to its reverse ticket', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state,kind)
     VALUES ('a','a','running',1,256,1,'10.66.0.2',1,1,'sending','user'),
            ('b','b','stopped',1,256,2,'10.66.0.3',1,1,'receiving','user'),
            ('c','c','running',1,256,3,'10.66.0.4',1,1,NULL,'builder')`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO operations (id,kind,target_id,principal,params,state,current_step,cancel_requested,revision,created_at)
     VALUES ('old','move-start','a','impd','{"impId":"a","issuer":"peer","requestId":"r"}','running','mark',0,0,1),
            ('later','move-start','a','impd','{"impId":"a","issuer":"peer","requestId":"r2"}','running','mark',0,0,2)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO operation_steps(operation_id,position,name,state,undo_record)
     VALUES ('old',0,'mark','running','{}'),('later',0,'mark','running','{"isBeforeMark":true}')`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO move_tickets(id,secret_sha256,name,bytes,issued_at,stream_by,imp_id,kind)
     VALUES ('inbound','hash','b',1,1,2,'b','set')`,
  );

  await ctx.migrate();

  const claims = await ctx.readClaims();

  expect(claims).toStrictEqual([
    {
      id: 'a',
      claim_feature: 'moves',
      ownership: 'starting/old',
      claim_owner_may: 'keep',
      claim_hidden: 0,
    },
    {
      id: 'b',
      claim_feature: 'moves',
      ownership: 'arriving/inbound',
      claim_owner_may: 'keep',
      claim_hidden: 1,
    },
    {
      id: 'c',
      claim_feature: 'images',
      ownership: 'builder/c',
      claim_owner_may: 'run',
      claim_hidden: 1,
    },
  ]);
});

test('it stores the destination refusal without a sender retry hint', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
     VALUES ('staged','dev','stopped',1,256,1,'10.66.0.2',1,1,'receiving')`,
  );

  await ctx.migrate();

  const refusal = await runSql(
    ctx.db,
    `SELECT json_extract(claim_refusal, '$.code') AS code,
       json_extract(claim_refusal, '$.data.retryAfterS') AS retry
     FROM imps WHERE id = 'staged'`,
  );

  expect(refusal).toStrictEqual([{ code: 'ARRIVING', retry: null }]);
});

test('it rolls back the whole conversion when the migration marker fails', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps(id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state)
     VALUES ('old','old','stopped',1,256,1,'10.66.0.2',1,1,'moved')`,
  );

  await runSql(
    ctx.db,
    `CREATE TRIGGER blocked AFTER INSERT ON kysely_migration
     WHEN NEW.name = '090_convert_move_and_builder_claims'
     BEGIN SELECT RAISE(ABORT, 'blocked marker'); END`,
  );

  const before = await ctx.readClaims();

  await expect(ctx.migrate()).rejects.toThrow('blocked marker');

  const remaining = await ctx.readClaims();

  expect(remaining).toStrictEqual(before);
});

test.each([
  { cut: 'marker', claim: null, version: '089_add_guest_services' },
  { cut: 'commit', claim: 'arriving/ticket', version: '090_convert_move_and_builder_claims' },
] as const)('it retains staged work from 089 when the worker exits after $cut', async (row) => {
  const directory = createTempDir('imp-090-cut-');
  const path = join(directory.path, 'imp.sqlite');
  const directPath = join(directory.path, 'direct.sqlite');

  const ctx = await setupTest(createUnmigratedDatabase(path));

  await seedLegacyStagedMove(ctx.db);

  await runSql(
    ctx.db,
    `INSERT INTO operations(id,kind,target_id,principal,params,state,current_step,cancel_requested,revision,created_at)
     VALUES ('receive','move-receive',NULL,'impd','{"ticketId":"ticket"}','running','accept',0,0,1)`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO operation_steps(operation_id,position,name,state,undo_record)
     VALUES ('receive',5,'accept','running','{}')`,
  );

  const before = await ctx.readStagedMoveState();

  const migration = '090_convert_move_and_builder_claims';

  const fixture = join(
    import.meta.dir,
    '../../../test-utils/platform/run-arrival-migration-cut.ts',
  );

  expect(before).toMatchObject({
    ticket: [{ id: 'ticket', imp_id: 'staged' }],
    work: [{ id: 'receive', kind: 'move-receive', current_step: 'accept' }],
    steps: [{ operation_id: 'receive', name: 'accept', undo_record: '{}' }],
    saved: [{ imp_id: 'staged', run: 'boot', services: '[]' }],
    pending: [{ imp_id: 'staged', service: 'web', attempt: 'attempt' }],
    version: [{ name: '089_add_guest_services' }],
  });

  await runSql(ctx.db, 'VACUUM INTO ?', [directPath]);

  const child = Bun.spawnSync([process.execPath, fixture, path, row.cut, migration, 'registered'], {
    timeout: 3000,
  });

  expect({
    exit: child.exitCode,
    notice: child.stdout.toString().trim(),
    error: child.stderr.toString(),
    stored: await ctx.readStagedMoveState(),
  }).toStrictEqual({
    exit: 1,
    notice: `worker exited after ${row.cut}`,
    error: '',
    stored: {
      ...before,
      imp: [{ move_state: 'receiving', move_ticket_id: null, claim_key: row.claim }],
      version: [{ name: row.version }],
      violations: [],
    },
  });

  const direct = await openHostDatabase(directPath, Date.now);

  onTestFinished(() => direct.destroy());

  const restarted = await openHostDatabase(path, Date.now);

  onTestFinished(() => restarted.destroy());

  const resumed = await ctx.readStagedMoveState(restarted);
  const uninterrupted = await ctx.readStagedMoveState(direct);

  expect(resumed).toStrictEqual(uninterrupted);

  expect(uninterrupted).toStrictEqual({
    ...before,
    imp: [{ move_state: 'receiving', move_ticket_id: null, claim_key: 'arriving/ticket' }],
    version: [{ name: migration }],
    violations: [],
  });
});

test('it stops at a staged imp whose own ticket is missing while a live ticket names it', async () => {
  const ctx = await setupTest();

  await runSql(
    ctx.db,
    `INSERT INTO imps
       (id,name,state,vcpus,memory_mib,slot,ip,created_at,last_active_at,move_state,move_ticket_id)
     VALUES ('staged','staged','stopped',1,256,1,'10.66.0.2',1,1,'receiving','missing')`,
  );

  await runSql(
    ctx.db,
    `INSERT INTO move_tickets(id,secret_sha256,name,bytes,imp_id,issued_at,stream_by,kind)
     VALUES ('live','hash','staged',1,'staged',1,2,'set')`,
  );

  await expect(ctx.migrate()).rejects.toThrow(
    'Cannot convert the claim of imp staged: receive ticket live names this imp, but the imp names ticket missing.',
  );

  const claims = await ctx.readClaims();

  expect(claims).toMatchObject([{ id: 'staged', ownership: null }]);
});

test.each([
  { stored: 'params', table: 'operations', key: 'id' },
  { stored: 'result', table: 'operations', key: 'id' },
  { stored: 'undo_record', table: 'operation_steps', key: 'operation_id' },
])('it names the open move start whose $stored is not valid JSON', async (row) => {
  const ctx = await setupTest();

  await ctx.writeRecordFixture({ phase: 'open', doneAt: null, hash: 'new-hash' });

  await runSql(
    ctx.db,
    `UPDATE ${row.table} SET ${row.stored} = '{"cut' WHERE ${row.key} = 'attempt'`,
  );

  await expect(ctx.migrate()).rejects.toThrow(
    'Cannot convert move start attempt of imp source: its stored work is not valid JSON.',
  );

  const claims = await ctx.readClaims();

  expect(claims).toMatchObject([{ id: 'source', ownership: null }]);
});
