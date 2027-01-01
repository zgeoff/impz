import type { Database } from 'bun:sqlite';
import * as z from 'zod';

const PINNED = `SELECT files_id FROM checkpoint_pins
  JOIN file_holds ON artifact_id = files_id AND holder = 'checkpoints:pin:' || caller`;

// The pinned checkpoint of the imp, by its label. The release keeps the label as a tag beside the
// holds, and the candidate keeps it on the hold.
export function checkCheckpoint(db: Database, impID: string, checkpointID: string): void {
  const holds = hasPinRows(db)
    ? `SELECT artifact_id FROM file_holds WHERE holder = 'checkpoints:' || $imp AND label = 'saved'
       INTERSECT ${PINNED}`
    : `SELECT artifact_id FROM artifact_holders WHERE holder = 'imp:' || $imp
       INTERSECT SELECT artifact_id FROM artifact_holders WHERE holder GLOB 'pin:*'
       INTERSECT SELECT artifact_id FROM artifact_tags WHERE scope = 'imp:' || $imp AND name = 'saved'`;

  const row = db
    .query(`SELECT id FROM artifacts WHERE id = $id AND origin_imp_id = $imp
      AND kind = 'checkpoint' AND state = 'ready' AND id IN (${holds})`)
    .get({ $id: checkpointID, $imp: impID });

  if (row === null) {
    throw new Error('Lost checkpoint');
  }
}

function hasPinRows(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'checkpoint_pins'")
      .get() !== null
  );
}

// The pin is all that keeps the checkpoint of a removed imp.
export function checkKeptCheckpoints(saved: Database, current: Database): void {
  const expected = readKeptCheckpoints(saved);

  const kept = new Set(readKeptCheckpoints(current));

  if (expected.length === 0) {
    throw new Error('Expected a pinned checkpoint of a removed imp');
  }

  if (expected.some((id) => !kept.has(id))) {
    throw new Error('Lost the checkpoint of a removed imp');
  }
}

function readKeptCheckpoints(db: Database): string[] {
  const pins = hasPinRows(db)
    ? `${PINNED} EXCEPT SELECT artifact_id FROM file_holds
       WHERE holder NOT GLOB 'checkpoints:pin:*'`
    : `SELECT artifact_id FROM artifact_holders WHERE holder GLOB 'pin:*'`;

  const rows = db
    .query(`SELECT id FROM artifacts WHERE kind = 'checkpoint' AND state = 'ready'
      AND origin_imp_id NOT IN (SELECT id FROM imps) AND id IN (${pins})`)
    .values();

  return z
    .array(z.tuple([z.string()]))
    .parse(rows)
    .flat();
}

export function readCreate(db: Database, name: string, state: string) {
  return z.tuple([z.object({ id: z.string(), target_id: z.string() })]).parse(
    db
      .query(`
 SELECT operations.id, target_id FROM operations JOIN imps ON imps.id = target_id
 WHERE imps.name = ? AND operations.kind IN ('imp.create', 'imp.new') AND operations.state = ? AND (? != 'running' OR operations.current_step = 'boot')`)
      .all(name, state, state),
  )[0];
}

// v9.0.0-rc.16 stores a create as imp.create, and a later release as imp.new with its own steps.
export function checkSteps(
  db: Database,
  operationID: string,
  bootState: 'running' | 'succeeded' = 'succeeded',
): void {
  const rows = db
    .query(`
 SELECT operations.kind || ' ' || position || ' ' || operation_steps.name || ' ' || operation_steps.state
 FROM operation_steps JOIN operations ON operations.id = operation_id
 WHERE operation_id = ? ORDER BY position`)
    .values(operationID);

  const steps = z
    .array(z.tuple([z.string()]))
    .parse(rows)
    .flat()
    .join(', ');

  const finishState = bootState === 'running' ? 'queued' : 'succeeded';

  const shapes = [
    `imp.create 0 network succeeded, imp.create 1 disk succeeded, imp.create 2 boot ${bootState}`,
    `imp.new 0 disk succeeded, imp.new 1 boot ${bootState}, imp.new 2 finish ${finishState}`,
  ];

  if (!shapes.includes(steps)) {
    throw new Error('Changed create steps');
  }
}

export function checkNewCreate(db: Database, name: string): void {
  const id = readCreate(db, name, 'succeeded').id;

  if (db.query("SELECT id FROM operations WHERE id = ? AND kind = 'imp.new'").get(id) === null) {
    throw new Error('The candidate stored a create under the kind of v9.0.0-rc.16');
  }

  checkSteps(db, id);
}

// The ticket of the move that the imp has under way.
export function readOpenTicket(db: Database, name: string) {
  const query = hasPhases(db)
    ? "SELECT id, imp_id FROM send_tickets WHERE imp_name = ? AND phase IN ('preparing', 'offered')"
    : `SELECT id, imp_id FROM move_send_tickets LEFT JOIN move_send_outcomes ON id = ticket_id
 WHERE imp_name = ? AND outcome IS NULL AND done_at IS NULL`;

  return z
    .tuple([z.object({ id: z.string(), imp_id: z.string() })])
    .parse(db.query(query).all(name))[0];
}

// Every ticket that the host sent, as a failed rehearsal prints it.
export function readSentTickets(db: Database): unknown[] {
  const query = hasPhases(db)
    ? 'SELECT id, imp_id, phase FROM send_tickets'
    : `SELECT id, imp_id, phase, outcome, done_at FROM move_send_tickets
 LEFT JOIN move_send_outcomes ON id = ticket_id`;

  return db.query(query).all();
}

// v9.0.0-rc.16 keeps the end of a move beside its ticket, and a later release in the ticket's phase.
function hasPhases(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE name = 'send_tickets'").get() !== null;
}

// A ticket issued after the copy still rules out restoring the saved sender.
export function checkHandover(
  saved: Database,
  current: Database,
  impID: string,
  ticketID: string,
): void {
  const savedTickets = hasPhases(saved) ? 'send_tickets' : 'move_send_tickets';

  if (
    saved.query('SELECT id FROM imps WHERE id = ?').get(impID) === null ||
    saved.query(`SELECT id FROM ${savedTickets} WHERE imp_id = ?`).get(impID) !== null
  ) {
    throw new Error('Expected the copy to predate the move');
  }

  if (current.query('SELECT id FROM imps WHERE id = ?').get(impID) !== null) {
    throw new Error('The sender kept the moved imp');
  }

  const handoverQuery = hasPhases(current)
    ? "SELECT id FROM send_tickets WHERE id = ? AND imp_id = ? AND phase = 'removed'"
    : `SELECT id FROM move_send_tickets JOIN move_send_outcomes ON id = ticket_id
 WHERE id = ? AND imp_id = ? AND outcome = 'moved' AND done_at IS NOT NULL`;

  const handedOver = current.query(handoverQuery).get(ticketID, impID);

  if (handedOver === null) {
    throw new Error('The sender lost the handover record');
  }
}
