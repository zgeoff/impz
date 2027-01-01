import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import {
  checkCheckpoint,
  checkHandover,
  checkKeptCheckpoints,
  checkNewCreate,
  checkSteps,
  readCreate,
  readOpenTicket,
  readSentTickets,
} from './check-checkpoint';

function setupTest() {
  const db = new Database(':memory:');

  onTestFinished(() => {
    db.close();
  });

  db.run(`
    CREATE TABLE artifacts(id,origin_imp_id,kind,state);
    CREATE TABLE artifact_holders(artifact_id,holder);
    CREATE TABLE artifact_tags(scope,name,artifact_id);
    CREATE TABLE operation_steps(operation_id,position,name,state);
    CREATE TABLE operations(id,kind,target_id,state,current_step);
    CREATE TABLE imps(id,name,kind);
    CREATE TABLE move_send_tickets(id,imp_id,imp_name,phase,done_at);
    CREATE TABLE move_send_outcomes(ticket_id,outcome);
  `);

  return { db };
}

test.each(['imp.create', 'imp.new'])('#readCreate finds a create stored as %s', (kind) => {
  const ctx = setupTest();

  ctx.db.run(`
 INSERT INTO imps VALUES ('reed','fern','user');
 INSERT INTO operations VALUES ('plant','${kind}','reed','running','boot');
 `);

  expect(readCreate(ctx.db, 'fern', 'running')).toStrictEqual({ id: 'plant', target_id: 'reed' });
});

test.each([
  'DELETE FROM artifacts',
  "DELETE FROM artifact_holders WHERE holder = 'imp:reed'",
  "DELETE FROM artifact_holders WHERE holder = 'pin:token:ci'",
  'DELETE FROM artifact_tags',
])('#checkCheckpoint rejects a checkpoint of the release after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO artifact_holders VALUES ('spring','imp:reed'),('spring','pin:token:ci');
    INSERT INTO artifact_tags VALUES ('imp:reed','saved','spring');
  `);

  checkCheckpoint(ctx.db, 'reed', 'spring');

  ctx.db.run(mutation);

  expect(() => {
    checkCheckpoint(ctx.db, 'reed', 'spring');
  }).toThrow('Lost checkpoint');
});

test.each([
  'DELETE FROM artifacts',
  "DELETE FROM file_holds WHERE holder = 'checkpoints:reed'",
  "DELETE FROM file_holds WHERE holder = 'checkpoints:pin:token:ci'",
  'UPDATE file_holds SET label = NULL',
  'DELETE FROM checkpoint_pins',
  "UPDATE checkpoint_pins SET caller = 'token:other'",
])('#checkCheckpoint rejects a checkpoint of the candidate after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    CREATE TABLE file_holds(artifact_id,holder,label);
    CREATE TABLE checkpoint_pins(caller,files_id,imp_id);
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO file_holds VALUES
      ('spring','checkpoints:reed','saved'),('spring','checkpoints:pin:token:ci',NULL);
    INSERT INTO checkpoint_pins VALUES ('token:ci','spring','reed');
  `);

  checkCheckpoint(ctx.db, 'reed', 'spring');

  ctx.db.run(mutation);

  expect(() => {
    checkCheckpoint(ctx.db, 'reed', 'spring');
  }).toThrow('Lost checkpoint');
});

test.each([
  'DELETE FROM artifacts',
  'DELETE FROM file_holds',
  'DELETE FROM checkpoint_pins',
  "INSERT INTO file_holds VALUES ('spring','checkpoints:reed',NULL)",
  "INSERT INTO file_holds VALUES ('spring','operation:gone',NULL)",
])('#checkKeptCheckpoints rejects a removed imp’s checkpoint after %s', (mutation) => {
  const saved = setupTest();
  const current = setupTest();

  saved.db.run(`
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO artifact_holders VALUES ('spring','pin:token:ci');
  `);

  current.db.run(`
    CREATE TABLE file_holds(artifact_id,holder,label);
    CREATE TABLE checkpoint_pins(caller,files_id,imp_id);
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO file_holds VALUES ('spring','checkpoints:pin:token:ci',NULL);
    INSERT INTO checkpoint_pins VALUES ('token:ci','spring','reed');
  `);

  checkKeptCheckpoints(saved.db, current.db);

  current.db.run(mutation);

  expect(() => {
    checkKeptCheckpoints(saved.db, current.db);
  }).toThrow('Lost the checkpoint of a removed imp');
});

test('#checkKeptCheckpoints rejects a copy in which every pinned checkpoint has its imp', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO imps VALUES ('reed','fern','user');
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO artifact_holders VALUES ('spring','pin:token:ci');
  `);

  expect(() => {
    checkKeptCheckpoints(ctx.db, ctx.db);
  }).toThrow('Expected a pinned checkpoint of a removed imp');
});

test.each([
  "UPDATE operation_steps SET name='launch' WHERE position=2",
  'UPDATE operation_steps SET position=position+1',
  "UPDATE operation_steps SET state='queued' WHERE position=2",
  "UPDATE operation_steps SET state='running' WHERE position=1",
])('#checkSteps rejects changed progress after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO operations VALUES ('plant','imp.create','reed','running','boot');
    INSERT INTO operation_steps VALUES ('plant',0,'network','succeeded'),('plant',1,'disk','succeeded'),('plant',2,'boot','running');
  `);

  checkSteps(ctx.db, 'plant', 'running');

  ctx.db.run(mutation);

  expect(() => {
    checkSteps(ctx.db, 'plant', 'running');
  }).toThrow('Changed create steps');
});

test.each([
  "UPDATE operation_steps SET name='launch' WHERE position=1",
  "UPDATE operation_steps SET state='running' WHERE position=2",
  'DELETE FROM operation_steps WHERE position=2',
  "UPDATE operations SET kind='imp.create'",
])('#checkSteps rejects changed progress of an imp.new after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO operations VALUES ('plant','imp.new','reed','running','boot');
    INSERT INTO operation_steps VALUES ('plant',0,'disk','succeeded'),('plant',1,'boot','running'),('plant',2,'finish','queued');
  `);

  checkSteps(ctx.db, 'plant', 'running');

  ctx.db.run(mutation);

  expect(() => {
    checkSteps(ctx.db, 'plant', 'running');
  }).toThrow('Changed create steps');
});

test('#checkNewCreate rejects a create under the kind of the old release', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO imps VALUES ('reed','fern','user');
    INSERT INTO operations VALUES ('plant','imp.create','reed','succeeded','boot');
    INSERT INTO operation_steps VALUES ('plant',0,'network','succeeded'),('plant',1,'disk','succeeded'),('plant',2,'boot','succeeded');
  `);

  expect(() => {
    checkNewCreate(ctx.db, 'fern');
  }).toThrow('under the kind of v9.0.0-rc.16');
});

test.each([
  "UPDATE operation_steps SET name='network' WHERE position=0",
  "UPDATE operation_steps SET state='running' WHERE position=2",
])('#checkNewCreate rejects a create of the candidate after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO imps VALUES ('reed','fern','user');
    INSERT INTO operations VALUES ('plant','imp.new','reed','succeeded','finish');
    INSERT INTO operation_steps VALUES ('plant',0,'disk','succeeded'),('plant',1,'boot','succeeded'),('plant',2,'finish','succeeded');
  `);

  checkNewCreate(ctx.db, 'fern');

  ctx.db.run(mutation);

  expect(() => {
    checkNewCreate(ctx.db, 'fern');
  }).toThrow('Changed create steps');
});

test('#readOpenTicket finds the one move under way in the tables of v9.0.0-rc.16', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO move_send_tickets VALUES
      ('crossing','reed','fern','asked',NULL),('return','reed','fern','asked',23),
      ('other','moss','ash','asked',NULL);
    INSERT INTO move_send_outcomes VALUES ('return','aborted');
  `);

  expect(readOpenTicket(ctx.db, 'fern')).toStrictEqual({ id: 'crossing', imp_id: 'reed' });
});

test('#readOpenTicket finds the one move under way in the phases of a later release', () => {
  const ctx = setupTest();

  ctx.db.run(`
    CREATE TABLE send_tickets(id,imp_id,imp_name,phase);
    INSERT INTO send_tickets VALUES
      ('crossing','reed','fern','offered'),('return','reed','fern','aborted'),
      ('other','moss','ash','offered');
  `);

  expect(readOpenTicket(ctx.db, 'fern')).toStrictEqual({ id: 'crossing', imp_id: 'reed' });
});

test('#readSentTickets lists the tickets of v9.0.0-rc.16 with their outcome', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO move_send_tickets VALUES ('crossing','reed','fern','asked',23);
    INSERT INTO move_send_outcomes VALUES ('crossing','moved');
  `);

  expect(readSentTickets(ctx.db)).toStrictEqual([
    { id: 'crossing', imp_id: 'reed', phase: 'asked', outcome: 'moved', done_at: 23 },
  ]);
});

test('#readSentTickets lists the tickets of a later release with their phase', () => {
  const ctx = setupTest();

  ctx.db.run(`
    CREATE TABLE send_tickets(id,imp_id,imp_name,phase);
    INSERT INTO send_tickets VALUES ('crossing','reed','fern','removed');
  `);

  expect(readSentTickets(ctx.db)).toStrictEqual([
    { id: 'crossing', imp_id: 'reed', phase: 'removed' },
  ]);
});

test('#checkHandover rejects a copy of a later release that holds a ticket of the imp', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO imps VALUES ('reed','fern','user');
    CREATE TABLE send_tickets(id,imp_id,imp_name,phase);
  `);

  const current = Database.deserialize(ctx.db.serialize());

  onTestFinished(() => {
    current.close();
  });

  current.run(`
    DELETE FROM imps;
    INSERT INTO send_tickets VALUES ('crossing','reed','fern','removed');
  `);

  checkHandover(ctx.db, current, 'reed', 'crossing');

  ctx.db.run("INSERT INTO send_tickets VALUES ('crossing','reed','fern','offered')");

  expect(() => {
    checkHandover(ctx.db, current, 'reed', 'crossing');
  }).toThrow('Expected the copy to predate the move');
});

test('#checkHandover requires the same ticket after the sender removes its imp', () => {
  const ctx = setupTest();

  ctx.db.run("INSERT INTO imps VALUES ('reed','fern','user')");

  const current = Database.deserialize(ctx.db.serialize());

  onTestFinished(() => {
    current.close();
  });

  current.run(`
    INSERT INTO move_send_tickets VALUES ('crossing','reed','fern','asked',23);
    INSERT INTO move_send_outcomes VALUES ('crossing','moved');
  `);

  expect(() => {
    checkHandover(ctx.db, current, 'reed', 'crossing');
  }).toThrow('kept the moved imp');

  current.run('DELETE FROM imps');

  checkHandover(ctx.db, current, 'reed', 'crossing');

  current.run('DELETE FROM move_send_outcomes');

  expect(() => {
    checkHandover(ctx.db, current, 'reed', 'crossing');
  }).toThrow('lost the handover record');
});

test('#checkHandover requires the last phase of the ticket on the candidate', () => {
  const ctx = setupTest();

  ctx.db.run("INSERT INTO imps VALUES ('reed','fern','user')");

  const current = Database.deserialize(ctx.db.serialize());

  onTestFinished(() => {
    current.close();
  });

  current.run(`
    DELETE FROM imps;
    CREATE TABLE send_tickets(id,imp_id,phase);
    INSERT INTO send_tickets VALUES ('crossing','reed','removed');
  `);

  checkHandover(ctx.db, current, 'reed', 'crossing');

  current.run("UPDATE send_tickets SET phase = 'aborted'");

  expect(() => {
    checkHandover(ctx.db, current, 'reed', 'crossing');
  }).toThrow('lost the handover record');
});
