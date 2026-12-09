import type { Insertable, Selectable, Updateable } from 'kysely';
import type { DB } from './db';
import type { ImpDatabase, ImpQueries } from './open-database';
import { probeSlotFree } from './probe-slot-free';
import type { LiveCheck, LiveGuard } from './types';

export type MoveTicketRow = Selectable<DB['move_tickets']>;

export type NewMoveTicketRow = Insertable<DB['move_tickets']>;

export function readMoveTicket(db: ImpQueries, id: string): Promise<MoveTicketRow | undefined> {
  return db.selectFrom('move_tickets').selectAll().where('id', '=', id).executeTakeFirst();
}

// The plaintext `<id>.<secret>` of a set ticket that this host minted, or undefined when the ticket
// is gone or holds no secret
export async function readSetTicketText(db: ImpQueries, id: string): Promise<string | undefined> {
  const row = await db
    .selectFrom('move_tickets')
    .select('set_secret')
    .where('id', '=', id)
    .where('kind', '=', 'set')
    .executeTakeFirst();

  const secret = row?.set_secret;

  return secret === undefined || secret === null ? undefined : `${id}.${secret}`;
}

export function readStagedMoveTicket(
  db: ImpQueries,
  impId: string,
): Promise<MoveTicketRow | undefined> {
  return db
    .selectFrom('move_tickets')
    .selectAll()
    .where('imp_id', '=', impId)
    .where('receipt', 'is not', null)
    .executeTakeFirst();
}

export function listMoveTickets(db: ImpQueries): Promise<MoveTicketRow[]> {
  return db.selectFrom('move_tickets').selectAll().execute();
}

export async function writeMoveTicket(db: ImpQueries, row: NewMoveTicketRow): Promise<void> {
  await db.insertInto('move_tickets').values(row).execute();
}

// The id of a live ticket that reserves the slot, leaving out the ticket that the caller owns
export async function readSlotReservation(
  db: ImpQueries,
  slot: number,
  now: number,
  exceptTicketId: string | undefined,
): Promise<string | undefined> {
  const row = await db
    .selectFrom('move_tickets')
    .select('id')
    .where('slot', '=', slot)
    .where('committed_at', 'is', null)
    .where('id', '!=', exceptTicketId ?? '')
    .where((eb) => eb.or([eb('stream_used_at', 'is not', null), eb('stream_by', '>', now)]))
    .executeTakeFirst();

  return row?.id;
}

export function createMoveTicketInFreeSlot(
  db: ImpDatabase,
  row: NewMoveTicketRow & { readonly slot: number },
  now: number,
  guard?: LiveGuard,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await guard?.(trx);

    if (!(await probeSlotFree(trx, row.slot, now))) {
      return false;
    }

    await writeMoveTicket(trx, row);

    return true;
  });
}

export async function updateMoveTicket(
  db: ImpQueries,
  id: string,
  fields: Updateable<DB['move_tickets']>,
): Promise<void> {
  await db.updateTable('move_tickets').set(fields).where('id', '=', id).execute();
}

// `check` runs first in the transaction that claims the stream, so a claim by a caller whose key
// was removed writes nothing.
export function claimMoveTicketStream(
  db: ImpDatabase,
  id: string,
  at: number,
  check?: LiveCheck,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await check?.(trx);

    const marked = await trx
      .updateTable('move_tickets')
      .set({ stream_used_at: at })
      .where('id', '=', id)
      .where('stream_used_at', 'is', null)
      .where('kind', '=', 'stream')
      .executeTakeFirst();

    return marked.numUpdatedRows > 0n;
  });
}

// Marks a set ticket read, so the expirer leaves it, and returns the time of the mark, which an
// earlier mark keeps. Undefined when the ticket is gone, or when a first read comes after the
// first-read deadline.
export async function claimMoveTicketSet(
  db: ImpQueries,
  id: string,
  at: number,
): Promise<number | undefined> {
  await db
    .updateTable('move_tickets')
    .set({ stream_used_at: at })
    .where('id', '=', id)
    .where('kind', '=', 'set')
    .where('stream_used_at', 'is', null)
    .where('stream_by', '>', at)
    .execute();

  const row = await db
    .selectFrom('move_tickets')
    .select('stream_used_at')
    .where('id', '=', id)
    .executeTakeFirst();

  return row?.stream_used_at ?? undefined;
}

// The set tickets that still hold a read or a place: not past the first-read deadline, or read
// already. `issuer` narrows the count to one sender.
export async function countLiveSetTickets(
  db: ImpQueries,
  now: number,
  issuer: string | null,
): Promise<number> {
  const base = db
    .selectFrom('move_tickets')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('kind', '=', 'set')
    .where((eb) => eb.or([eb('stream_by', '>', now), eb('stream_used_at', 'is not', null)]));

  const row = await (
    issuer === null ? base : base.where('peer_issuer', '=', issuer)
  ).executeTakeFirstOrThrow();

  return row.count;
}

// Removes the set tickets that no read began before their first-read deadline; the number it
// removed. A stream ticket past its window stays, so a late stream still hears that it expired.
export async function removeExpiredMoveTickets(db: ImpQueries, now: number): Promise<number> {
  const removed = await db
    .deleteFrom('move_tickets')
    .where('kind', '=', 'set')
    .where('stream_used_at', 'is', null)
    .where('stream_by', '<', now)
    .executeTakeFirst();

  return Number(removed.numDeletedRows);
}

// The ticket and each ticket that it was reissued from, newest first: the tickets of one move
export async function listReissueChain(db: ImpQueries, id: string): Promise<string[]> {
  const chain: string[] = [];
  const next: { id: string | null } = { id };

  while (next.id !== null && !chain.includes(next.id)) {
    const row = await db
      .selectFrom('move_tickets')
      .select(['id', 'reissued_from'])
      .where('id', '=', next.id)
      .executeTakeFirst();

    if (row === undefined) {
      break;
    }

    chain.push(row.id);

    next.id = row.reissued_from;
  }

  return chain;
}

// removes the ticket and each ticket that it was reissued from
export async function removeMoveTicketChain(db: ImpQueries, id: string): Promise<void> {
  const chain = await listReissueChain(db, id);

  await db
    .deleteFrom('move_tickets')
    .where('id', 'in', [id, ...chain])
    .execute();
}

export async function removeMoveTickets(
  db: ImpQueries,
  id: string,
  impId: string | null,
): Promise<void> {
  await db
    .deleteFrom('move_tickets')
    .where((eb) =>
      eb.or([eb('id', '=', id), ...(impId === null ? [] : [eb('imp_id', '=', impId)])]),
    )
    .execute();
}
