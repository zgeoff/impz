import type { Database } from 'bun:sqlite';
import * as z from 'zod';

export function checkCheckpoint(db: Database, impID: string, checkpointID: string): void {
  const row = db
    .query(`SELECT artifacts.id FROM artifacts JOIN artifact_holders ON artifacts.id = artifact_id
 WHERE artifacts.id = ? AND origin_imp_id = ? AND kind = 'checkpoint' AND state = 'ready' AND holder = ?`)
    .get(checkpointID, impID, `imp:${impID}`);

  if (row === null) {
    throw new Error('Lost checkpoint');
  }
}

export function readCreate(db: Database, name: string, state: string) {
  return z.tuple([z.object({ id: z.string(), target_id: z.string() })]).parse(
    db
      .query(`
 SELECT operations.id, target_id FROM operations JOIN imps ON imps.id = target_id
 WHERE imps.name = ? AND operations.kind = 'imp.create' AND operations.state = ? AND (? != 'running' OR operations.current_step = 'boot')`)
      .all(name, state, state),
  )[0];
}

export function checkSteps(
  db: Database,
  operationID: string,
  bootState: 'running' | 'succeeded' = 'succeeded',
): void {
  const rows = db
    .query(
      'SELECT position,name,state FROM operation_steps WHERE operation_id = ? ORDER BY position',
    )
    .all(operationID);

  const steps = z.tuple([
    z.object({ position: z.literal(0), name: z.literal('network'), state: z.literal('succeeded') }),
    z.object({ position: z.literal(1), name: z.literal('disk'), state: z.literal('succeeded') }),
    z.object({ position: z.literal(2), name: z.literal('boot'), state: z.literal(bootState) }),
  ]);

  if (!steps.safeParse(rows).success) {
    throw new Error('Changed create steps');
  }
}

// A create of the candidate is stored under its own kind, with its own steps.
export function checkNewCreate(db: Database, name: string): void {
  const rows = db
    .query(`
 SELECT operation_steps.position, operation_steps.name, operation_steps.state FROM operation_steps
 JOIN operations ON operations.id = operation_id JOIN imps ON imps.id = target_id
 WHERE imps.name = ? AND operations.kind = 'imp.new' AND operations.state = 'succeeded'
 ORDER BY operation_steps.position`)
    .all(name);

  const steps = z.tuple([
    z.object({ position: z.literal(0), name: z.literal('disk'), state: z.literal('succeeded') }),
    z.object({ position: z.literal(1), name: z.literal('boot'), state: z.literal('succeeded') }),
    z.object({ position: z.literal(2), name: z.literal('finish'), state: z.literal('succeeded') }),
  ]);

  if (!steps.safeParse(rows).success) {
    throw new Error('Changed steps of a new create');
  }
}

// A ticket issued after the copy still rules out restoring the saved sender.
export function checkHandover(
  saved: Database,
  current: Database,
  impID: string,
  ticketID: string,
): void {
  if (
    saved.query('SELECT id FROM imps WHERE id = ?').get(impID) === null ||
    saved.query('SELECT id FROM move_send_tickets WHERE imp_id = ?').get(impID) !== null
  ) {
    throw new Error('Expected the copy to predate the move');
  }

  if (current.query('SELECT id FROM imps WHERE id = ?').get(impID) !== null) {
    throw new Error('The sender kept the moved imp');
  }

  const handedOver = current
    .query(`SELECT id FROM move_send_tickets JOIN move_send_outcomes ON id = ticket_id
 WHERE id = ? AND imp_id = ? AND outcome = 'moved' AND done_at IS NOT NULL`)
    .get(ticketID, impID);

  if (handedOver === null) {
    throw new Error('The sender lost the handover record');
  }
}
