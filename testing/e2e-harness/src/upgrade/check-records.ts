import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod';
import {
  checkCheckpoint,
  checkHandover,
  checkKeptCheckpoints,
  checkNewCreate,
  checkSteps,
  readCreate,
} from './check-checkpoint';
import { checkImages, removeAlias } from './check-images';

const [directory, impID, checkpointID, phase] = z
  .tuple([
    z.string(),
    z.string(),
    z.string(),
    z.enum([
      'baseline',
      'candidate',
      'offered',
      'settled',
      'building',
      'interrupted',
      'recovered',
      'diagnose',
    ]),
  ])
  .parse(process.argv.slice(2));

const saved = new Database(join(directory, 'db-copies', 'rehearsal.sqlite'), { readonly: true });
const current = new Database(join(directory, 'db', 'imp.sqlite'), { readonly: true });

function checkFault(
  plantFault: (db: Database) => boolean,
  diagnostic: string,
  check: (db: Database) => void,
): void {
  const damaged = Database.deserialize(saved.serialize());

  try {
    damaged.run('PRAGMA foreign_keys = OFF');

    if (!plantFault(damaged)) {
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

const offered = Bun.file(join(directory, 'offered.json'));
const interrupted = Bun.file(join(directory, 'interrupted.json'));
const building = Bun.file(join(directory, 'building.json'));

// The release marks a builder by its kind, and the candidate by its claim.
function readBuilders() {
  const claims = current
    .query("SELECT name FROM pragma_table_info('imps') WHERE name = 'claim_feature'")
    .all();

  const mark = claims.length > 0 ? "claim_feature = 'images'" : "kind = 'builder'";

  return z
    .array(z.object({ id: z.string(), state: z.string() }))
    .parse(current.query(`SELECT id, state FROM imps WHERE ${mark}`).all());
}

async function requireHandover(): Promise<void> {
  const raw: unknown = await offered.json();

  const ticket = z.object({ id: z.string(), imp_id: z.string() }).parse(raw);

  checkHandover(saved, current, ticket.imp_id, ticket.id);
}

if (phase === 'diagnose') {
  console.error('Observed image builders', readBuilders());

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

checkImages(saved, current);

console.log(`The host kept every name, alias, pin and hold of its images: ${phase}`);

checkKeptCheckpoints(saved, current);

console.log(`The host kept the pinned checkpoint of the imp and of a removed one: ${phase}`);

if (phase === 'baseline') {
  checkFault(
    (db) => removeAlias(db, 'stable'),
    'Lost alias stable of web',
    (db) => {
      checkImages(saved, db);
    },
  );

  checkFault(
    (db) => db.query('DELETE FROM artifacts WHERE id = ?').run(checkpointID).changes === 1,
    'Lost checkpoint',
    (db) => {
      checkCheckpoint(db, impID, checkpointID);
    },
  );

  checkFault(
    (db) =>
      db
        .query(
          "UPDATE operation_steps SET name = 'renamed' WHERE operation_id = ? AND name = 'boot'",
        )
        .run(creation.id).changes === 1,
    'Changed create steps',
    (db) => {
      checkSteps(db, creation.id);
    },
  );
}

if (phase === 'candidate') {
  checkNewCreate(current, 'comparison');
}

if (phase === 'offered') {
  const [ticket] = z.tuple([z.object({ id: z.string(), imp_id: z.string() })]).parse(
    current
      .query(`
 SELECT id, imp_id FROM move_send_tickets LEFT JOIN move_send_outcomes ON id = ticket_id
 WHERE imp_name = 'halted' AND outcome IS NULL AND done_at IS NULL`)
      .all(),
  );

  await Bun.write(offered, JSON.stringify(ticket));
}

if (phase === 'settled') {
  await requireHandover();
}

if (phase === 'interrupted') {
  const pending = readCreate(current, 'pending', 'running');

  checkSteps(current, pending.id, 'running');

  await Bun.write(interrupted, JSON.stringify({ pending }));
}

if (phase === 'building') {
  const [builder] = z
    .tuple([z.object({ id: z.string(), state: z.literal('running') })])
    .parse(readBuilders());

  if (!existsSync(join(directory, 'imps', builder.id))) {
    throw new Error('Could not find the files of the image builder');
  }

  await Bun.write(building, JSON.stringify(builder));
}

if (phase === 'recovered') {
  const rawCreate: unknown = await interrupted.json();
  const rawBuilder: unknown = await building.json();

  const work = z
    .object({ pending: z.object({ id: z.string(), target_id: z.string() }) })
    .parse(rawCreate);

  const pending = work.pending;
  const builder = z.object({ id: z.string() }).parse(rawBuilder);
  const resumed = readCreate(current, 'pending', 'succeeded');

  if (pending.id !== resumed.id || pending.target_id !== resumed.target_id) {
    throw new Error('The release replaced the interrupted create');
  }

  checkSteps(current, resumed.id);

  if (readBuilders().length > 0 || existsSync(join(directory, 'imps', builder.id))) {
    throw new Error('The candidate kept the image builder of a build that had ended');
  }

  await requireHandover();
}

current.close();
saved.close();
