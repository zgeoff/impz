import { Database } from 'bun:sqlite';
import { expect, onTestFinished, test } from 'bun:test';
import {
  checkCheckpoint,
  checkHandover,
  checkNewCreate,
  checkSteps,
  readCreate,
} from './check-checkpoint';

function setupTest() {
  const db = new Database(':memory:');

  onTestFinished(() => {
    db.close();
  });

  db.run(`
    CREATE TABLE artifacts(id,origin_imp_id,kind,state);
    CREATE TABLE artifact_holders(artifact_id,holder);
    CREATE TABLE operation_steps(operation_id,position,name,state);
    CREATE TABLE operations(id,kind,target_id,state,current_step);
    CREATE TABLE imps(id,name,kind);
    CREATE TABLE move_send_tickets(id,imp_id,done_at);
    CREATE TABLE move_send_outcomes(ticket_id,outcome);
  `);

  return { db };
}

test('#readCreate distinguishes the operation kind from the imp kind', () => {
  const ctx = setupTest();

  ctx.db.run(`
 INSERT INTO imps VALUES ('reed','fern','user');
 INSERT INTO operations VALUES ('plant','imp.create','reed','running','boot');
 `);

  expect(readCreate(ctx.db, 'fern', 'running')).toStrictEqual({ id: 'plant', target_id: 'reed' });
});

test('#checkCheckpoint rejects a dropped checkpoint even with the holder intact', () => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO artifacts VALUES ('spring','reed','checkpoint','ready');
    INSERT INTO artifact_holders VALUES ('spring','imp:reed');
  `);

  checkCheckpoint(ctx.db, 'reed', 'spring');

  ctx.db.run('DELETE FROM artifacts');

  expect(() => {
    checkCheckpoint(ctx.db, 'reed', 'spring');
  }).toThrow('Lost checkpoint');
});

test.each([
  "UPDATE operation_steps SET name='launch' WHERE position=2",
  'UPDATE operation_steps SET position=position+1',
  "UPDATE operation_steps SET state='queued' WHERE position=2",
  "UPDATE operation_steps SET state='running' WHERE position=1",
])('#checkSteps rejects changed progress after %s', (mutation) => {
  const ctx = setupTest();

  ctx.db.run(`
    INSERT INTO operation_steps VALUES ('plant',0,'network','succeeded'),('plant',1,'disk','succeeded'),('plant',2,'boot','running');
  `);

  checkSteps(ctx.db, 'plant', 'running');

  ctx.db.run(mutation);

  expect(() => {
    checkSteps(ctx.db, 'plant', 'running');
  }).toThrow('Changed create steps');
});

test.each([
  "UPDATE operation_steps SET name='network' WHERE position=0",
  "UPDATE operation_steps SET state='running' WHERE position=2",
  "UPDATE operations SET kind='imp.create'",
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
  }).toThrow('Changed steps of a new create');
});

test('#checkHandover requires the same ticket after the sender removes its imp', () => {
  const ctx = setupTest();

  ctx.db.run("INSERT INTO imps VALUES ('reed','fern','user')");

  const current = Database.deserialize(ctx.db.serialize());

  onTestFinished(() => {
    current.close();
  });

  current.run(`
    INSERT INTO move_send_tickets VALUES ('crossing','reed',23);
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
