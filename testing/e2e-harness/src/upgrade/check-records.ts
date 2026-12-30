import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import * as z from 'zod';
import {
  checkCheckpoint,
  checkHandover,
  checkNewCreate,
  checkSteps,
  readCreate,
} from './check-checkpoint';

const [directory, impID, checkpointID, phase] = z
  .tuple([
    z.string(),
    z.string(),
    z.string(),
    z.enum(['baseline', 'candidate', 'interrupted', 'recovered', 'diagnose']),
  ])
  .parse(process.argv.slice(2));

const saved = new Database(join(directory, 'db-copies', 'rehearsal.sqlite'), { readonly: true });
const current = new Database(join(directory, 'db', 'imp.sqlite'), { readonly: true });

function checkFault(
  sql: string,
  id: string,
  diagnostic: string,
  check: (db: Database) => void,
): void {
  const damaged = Database.deserialize(saved.serialize());

  try {
    damaged.run('PRAGMA foreign_keys = OFF');

    if (damaged.query(sql).run(id).changes !== 1) {
      throw new Error('Could not plant the fault');
    }

    try {
      check(damaged);
    } catch (error) {
      if (error instanceof Error && error.message === diagnostic) {
        console.log(`Caught the planted fault: ${diagnostic}`);

        return;
      }

      throw error;
    }

    throw new Error(`Missed the planted fault: ${diagnostic}`);
  } finally {
    damaged.close();
  }
}

const evidence = Bun.file(join(directory, 'interrupted.json'));

if (phase === 'diagnose') {
  const expected = await evidence.text();

  console.error('Expected interrupted work', expected);

  console.error(
    'Observed creates',
    current
      .query(
        `SELECT id, target_id, state, current_step, error_code FROM operations WHERE kind IN ('imp.create', 'imp.new')`,
      )
      .all(),
  );

  console.error(
    'Observed handovers',
    current
      .query(
        `SELECT id, imp_id, phase, outcome, done_at FROM move_send_tickets LEFT JOIN move_send_outcomes ON id=ticket_id`,
      )
      .all(),
  );
}

const creation = readCreate(saved, 'active', 'succeeded');

if (creation.target_id !== impID) {
  throw new Error('The saved create belongs to another imp');
}

for (const db of [saved, current]) {
  checkCheckpoint(db, impID, checkpointID);
  checkSteps(db, creation.id);
}

if (phase === 'baseline') {
  checkFault('DELETE FROM artifacts WHERE id = ?', checkpointID, 'Lost checkpoint', (db) => {
    checkCheckpoint(db, impID, checkpointID);
  });

  checkFault(
    "UPDATE operation_steps SET name = 'renamed' WHERE operation_id = ? AND name = 'boot'",
    creation.id,
    'Changed create steps',
    (db) => {
      checkSteps(db, creation.id);
    },
  );
}

if (phase === 'candidate') {
  checkNewCreate(current, 'comparison');
}

if (phase === 'interrupted') {
  const pending = readCreate(current, 'pending', 'running');

  checkSteps(current, pending.id, 'running');

  const [ticket] = z.tuple([z.object({ id: z.string(), imp_id: z.string() })]).parse(
    current
      .query(`
 SELECT id, imp_id FROM move_send_tickets LEFT JOIN move_send_outcomes ON id = ticket_id
 WHERE imp_name = 'halted' AND outcome IS NULL AND done_at IS NULL`)
      .all(),
  );

  await Bun.write(evidence, JSON.stringify({ pending, ticket }));
}

if (phase === 'recovered') {
  const raw: unknown = await evidence.json();

  const interrupted = z
    .object({
      pending: z.object({ id: z.string(), target_id: z.string() }),
      ticket: z.object({ id: z.string(), imp_id: z.string() }),
    })
    .parse(raw);

  const pending = interrupted.pending;
  const ticket = interrupted.ticket;
  const resumed = readCreate(current, 'pending', 'succeeded');

  if (pending.id !== resumed.id || pending.target_id !== resumed.target_id) {
    throw new Error('The release replaced the interrupted create');
  }

  checkSteps(current, resumed.id);
  checkHandover(saved, current, ticket.imp_id, ticket.id);
}

current.close();
saved.close();
