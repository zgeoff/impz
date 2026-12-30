import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { checkSendOffer } from '../../features/moves/check-send-offer';
import type { MoveClaims } from '../../features/moves/move-claims';
import { collectIndexArtifactIDs } from '../../features/moves/sets/collect-index-artifact-ids';
import { ARTIFACT_PUBLISH_KIND } from '../../features/moves/sets/constants';
import { OciIndexSchema } from '../../features/moves/sets/oci-index-schema';
import { toSha256Digest } from '../../features/moves/sets/to-sha256-digest';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpDatabase, ImpQueries } from '../../platform/db/open-database';
import { readOpenRemovals } from '../../platform/db/read-open-removals';
import {
  listExpiredSendTickets,
  listUnfinishedSendDones,
  listUnreadSendTickets,
  readLatestSendTicket,
  readOpenSendTicket,
  readSendTicket,
} from '../../platform/db/read-send-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { removeFinishedSendTickets } from '../../platform/db/remove-finished-send-tickets';
import { toMoveClaim } from '../../platform/db/to-move-claim';
import type { LiveGuard, SendWriteBound } from '../../platform/db/types';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeSendOutcome } from '../../platform/db/write-send-outcome';
import { isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { removeSetIndex } from '../artifact-sets/remove-set-index';
import { isSameHash, readTicketHeader } from './build-ticket-header';
import { MoveRequestError } from './move-request-error';
import { NO_SUCH_TICKET_REASON } from './no-such-ticket-reason';
import type { PeerSigner } from './peer-signer';
import { readSendFetched } from './read-send-fetched';
import { recordSendTicket, recordSendTicketHash } from './record-send-ticket';
import type { HashedSendTicketInput, SendTicketInput } from './record-send-ticket';
import type { CheckedSendTicket, SendAnswer, SetReader } from './types';
import { withSendTicketTransaction } from './with-send-ticket-transaction';
import { writeSendRead } from './write-send-read';

export interface SendTicketsDeps {
  readonly claims: Pick<MoveClaims, 'writeClaim' | 'buildToken'>;
  readonly db: ImpDatabase;
  readonly signer: Pick<PeerSigner, 'readIssuer'>;
  readonly imps: Pick<Imps, 'destroyImp'>;
  readonly releaseName: () => Promise<void>;
  readonly now: () => number;
}

// What the receiver's signed calls on the sender's ticket do, answered from the sender's record
export interface SendCalls {
  readonly requireTicket: (request: Request) => Promise<CheckedSendTicket>;

  // the ticket with the phase that what the receiver read gives it, `fetched` once its reads make
  // a whole fetch; it writes nothing, and the accept checks the same before it writes
  readonly readFetched: (checked: CheckedSendTicket) => Promise<CheckedSendTicket | null>;
  readonly accept: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly abort: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly ask: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly done: (checked: CheckedSendTicket) => Promise<SendAnswer>;

  // the ticket that this secret opens, for a read of its set
  readonly readSetReader: (ticket: OpaqueToken) => Promise<SetReader | null>;
  readonly recordRead: (ticketId: string, digest: string, signal?: AbortSignal) => Promise<void>;
}

export interface SendTickets {
  readonly calls: SendCalls;
  readonly record: (input: Readonly<SendTicketInput>) => Promise<void>;
  readonly recordHash: (input: Readonly<HashedSendTicketInput>) => Promise<void>;

  // the ticket of an imp that nothing has ended: not aborted, and not done
  readonly readImpTicket: (impId: string) => Promise<SendTicketRecord | undefined>;

  // the newest ticket of an imp, aborted ones included, which a status reports
  readonly readStatusTicket: (impId: string) => Promise<SendTicketRecord | undefined>;

  // writes `aborted` for the ticket unless it has `moved`, and answers with the outcome on record
  readonly abortTicket: (
    ticket: SendTicketRecord,
    bound: SendWriteBound,
    guard?: LiveGuard,
  ) => Promise<SendAnswer>;

  // aborts each ticket past its expiry that has no outcome, and each that no read began 30 minutes
  // after it was recorded; the number of tickets it aborted
  readonly expire: () => Promise<number>;

  // removes each finished ticket that expired more than 7 days ago; the number it removed
  readonly removeFinished: () => Promise<number>;

  // finishes each `done` that a restart cut short
  readonly recover: () => Promise<void>;
}

// The receiver reads a set within 30 minutes of minting its ticket, which comes before this host
// records it, so a ticket older than this with no read will never be read.
const FIRST_READ_WAIT_MS = 30 * 60 * 1000;

// how long a finished ticket stays after its expiry, for a receiver that restarts late to ask
const FINISHED_TICKET_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function createSendTickets(deps: SendTicketsDeps): SendTickets {
  const abortTicket = (
    ticket: SendTicketRecord,
    bound: SendWriteBound,
    guard?: LiveGuard,
  ): Promise<SendAnswer> =>
    withSendTicketTransaction(deps, async (trx, nowMs) => {
      await guard?.(trx);

      return writeAborted(deps.claims, trx, nowMs, { ticketId: ticket.id, bound });
    });

  // Writes `moved` and the phase `accepted` together, and marks the imp moved, unless an outcome is
  // on record, which it answers as it is. It refuses an expired ticket with GONE, and one whose
  // reads make no whole fetch with CONFLICT, before it writes anything.
  const writeAccepted = (ticketId: string): Promise<SendAnswer> =>
    withSendTicketTransaction(deps, async (trx, nowMs) => {
      const ticket = await requireSendTicket(trx, ticketId);

      if (ticket.outcome !== null) {
        return { outcome: ticket.outcome, phase: ticket.phase };
      }

      if (ticket.expires_at <= nowMs) {
        throw new MoveRequestError('GONE', 'the move ticket has expired');
      }

      const settled = await readSendFetched(trx, ticket);

      if (settled !== null && settled.row.phase !== 'fetched') {
        throw new MoveRequestError(
          'CONFLICT',
          `an accept needs a fetched ticket, not ${settled.row.phase}`,
        );
      }

      const imp = await readImpById(trx, ticket.imp_id);

      // an imp that no longer carries its mark has left the move, so the accept cannot move it
      const key = `leaving/${ticket.id}`;

      if (imp === undefined || toMoveClaim(imp.claim)?.key !== key) {
        getImpdLogger('move').warning(
          'the receiver accepted move {ticket}, but its imp no longer carries the move mark: aborted',
          { ticket: ticket.id },
        );

        return writeAborted(deps.claims, trx, nowMs, {
          ticketId: ticket.id,
          bound: 'before-expiry',
        });
      }

      if (
        settled === null ||
        settled.annotations === null ||
        !(await checkSendOffer(trx, ticket, settled.annotations))
      ) {
        getImpdLogger('move').warning(
          'cannot verify the offered grants of move {ticket} against the current imp: aborted',
          { ticket: ticket.id },
        );

        return writeAborted(deps.claims, trx, nowMs, {
          ticketId: ticket.id,
          bound: 'before-expiry',
        });
      }

      const outcome = await writeSendOutcome(trx, ticket.id, 'moved', {
        atMs: nowMs,
        bound: 'before-expiry',
      });

      invariant(outcome === 'moved', `ticket ${ticket.id}: its accept wrote no outcome`);

      const phase = await trx
        .updateTable('move_send_tickets')
        .set({ phase: 'accepted' })
        .where('id', '=', ticket.id)
        .where('phase', 'in', ['open', 'fetched'])
        .executeTakeFirst();

      invariant(phase.numUpdatedRows === 1n, `ticket ${ticket.id}: its accept wrote no phase`);

      await deps.claims.writeClaim(trx, imp, key, `gone/${ticket.id}`);

      return { outcome: 'moved', phase: 'accepted' };
    });

  // Moves an accepted ticket to `committed` and answers the ticket as it stands. An accept's own
  // step lands only before the expiry; after it, the next `ask` takes the step.
  const writeCommitted = (ticketId: string, bound: SendWriteBound): Promise<SendAnswer> =>
    withSendTicketTransaction(deps, async (trx, nowMs) => {
      const ticket = await requireSendTicket(trx, ticketId);

      if (
        ticket.phase !== 'accepted' ||
        (bound === 'before-expiry' && ticket.expires_at <= nowMs)
      ) {
        return { outcome: ticket.outcome, phase: ticket.phase };
      }

      invariant(ticket.outcome === 'moved', `ticket ${ticket.id}: accepted with no moved outcome`);

      const written = await trx
        .updateTable('move_send_tickets')
        .set({ phase: 'committed' })
        .where('id', '=', ticket.id)
        .where('phase', '=', 'accepted')
        .executeTakeFirst();

      invariant(written.numUpdatedRows === 1n, `ticket ${ticket.id}: its commit wrote no phase`);

      return { outcome: 'moved', phase: 'committed' };
    });

  const accept = async (checked: CheckedSendTicket): Promise<SendAnswer> => {
    const written = await writeAccepted(checked.row.id);

    if (written.outcome !== 'moved') {
      return written;
    }

    // the receiver takes the name over, so the tailnet name goes before it hears the answer
    await deps.releaseName().catch((error: unknown) => {
      getImpdLogger('move').warning('tailnet name not released yet: {error}', {
        error: getErrorMessage(error),
      });
    });

    return writeCommitted(checked.row.id, 'before-expiry');
  };

  // Removes the copy that the sender kept, the imp first and then its set, and marks the ticket
  // done. A copy that is gone already is no failure, so a restart can run it again.
  const finishDone = async (ticket: SendTicketRecord): Promise<void> => {
    const imp = await readImpById(deps.db, ticket.imp_id);

    if (imp !== undefined && toMoveClaim(imp.claim)?.key === `gone/${ticket.id}`) {
      try {
        await deps.imps.destroyImp(
          { kind: 'resolved', imp },
          {
            sendTicketId: ticket.id,
            token: deps.claims.buildToken(`gone/${ticket.id}`),
          },
        );
      } catch (error) {
        const isStale = isImpdError(error, 'CLAIM_CHANGED') || isImpdError(error, 'CLAIM_ENDED');

        if (!isImpdError(error, 'NOT_FOUND') && !isStale) {
          throw error;
        }
      }
    }

    // a second `done` that finished first leaves no row to mark, or no ticket at all once the
    // expiry reconciler has pruned it
    await withSendTicketTransaction(deps, async (trx, nowMs) => {
      const current = await readSendTicket(trx, ticket.id);

      await removeSetIndex(trx, ticket.set_name);

      if (current === undefined || current.done_at !== null) {
        return;
      }

      const written = await trx
        .updateTable('move_send_tickets')
        .set({ done_at: nowMs })
        .where('id', '=', ticket.id)
        .where('done_at', 'is', null)
        .executeTakeFirst();

      invariant(written.numUpdatedRows === 1n, `ticket ${ticket.id}: its done wrote no finish`);
    });
  };

  const done = async (checked: CheckedSendTicket): Promise<SendAnswer> => {
    const marked = await withSendTicketTransaction(deps, async (trx, nowMs) => {
      const ticket = await requireSendTicket(trx, checked.row.id);

      if (ticket.outcome !== 'moved') {
        throw new MoveRequestError('CONFLICT', 'nothing to remove: this move has no moved outcome');
      }

      if (ticket.done_requested_at === null) {
        const written = await trx
          .updateTable('move_send_tickets')
          .set({ done_requested_at: nowMs })
          .where('id', '=', ticket.id)
          .where('done_requested_at', 'is', null)
          .executeTakeFirst();

        invariant(written.numUpdatedRows === 1n, `ticket ${ticket.id}: its done wrote no mark`);
      }

      return ticket;
    });

    if (marked.done_at === null) {
      await finishDone(marked);
    }

    return { outcome: 'moved', phase: marked.phase };
  };

  return {
    calls: {
      requireTicket: async (request) => {
        const ticket = readTicketHeader(request);

        if (ticket === null) {
          throw new MoveRequestError(
            'UNAUTHORIZED',
            'no move ticket in the Imp-Move-Ticket header',
          );
        }

        const row = await readSendTicket(deps.db, ticket.id);

        // a receiver acts on the first answer alone: this host has no ticket with that ID
        if (row === undefined) {
          throw new MoveRequestError('UNAUTHORIZED', 'no such move ticket', undefined, {
            reason: NO_SUCH_TICKET_REASON,
          });
        }

        if (!isSameHash(row.secret_sha256, hashSecret(ticket.secret).toString('hex'))) {
          throw new MoveRequestError('UNAUTHORIZED', 'unknown move ticket');
        }

        return { row, ticket };
      },
      readFetched: async (checked) => {
        if (checked.row.phase !== 'open') {
          return checked;
        }

        const settled = await readSendFetched(deps.db, checked.row);

        return settled === null ? null : { ...checked, row: settled.row };
      },
      accept,
      abort: async (checked) => {
        const answer = await abortTicket(checked.row, 'before-expiry');

        // the receiver's own log holds its reason, which the call does not carry
        getImpdLogger('move').info('the receiver gave up move {ticket}; its outcome is {outcome}', {
          ticket: checked.row.id,
          outcome: answer.outcome ?? 'none',
        });

        return answer;
      },
      ask: (checked) => writeCommitted(checked.row.id, 'any-time'),
      done,

      readSetReader: async (ticket) => {
        const row = await readSendTicket(deps.db, ticket.id);

        if (
          row === undefined ||
          !isSameHash(row.secret_sha256, hashSecret(ticket.secret).toString('hex'))
        ) {
          return null;
        }

        return {
          ticketId: row.id,
          setName: row.set_name,
          issuer: row.peer_issuer,
          expiresAtMs: row.expires_at,
          phase: row.phase,
          outcome: row.outcome,
        };
      },
      recordRead: (ticketId, digest, signal) =>
        withSendTicketTransaction(deps, (trx, nowMs) =>
          writeSendRead(trx, { ticketId, digest, nowMs, signal }),
        ),
    },

    record: (input) => recordSendTicket(deps, input),
    recordHash: (input) => recordSendTicketHash(deps, input),

    readImpTicket: (impId) => readOpenSendTicket(deps.db, impId),
    readStatusTicket: (impId) => readLatestSendTicket(deps.db, impId),

    abortTicket,

    expire: () =>
      withSendTicketTransaction(deps, async (trx, nowMs) => {
        const late = await listExpiredSendTickets(trx, nowMs);
        const unread = await listUnreadSendTickets(trx, nowMs - FIRST_READ_WAIT_MS);

        const lateIds = new Set(late.map((ticket) => ticket.id));

        const expired = [...late, ...unread.filter((ticket) => !lateIds.has(ticket.id))];

        for (const ticket of expired) {
          await writeAborted(deps.claims, trx, nowMs, { ticketId: ticket.id, bound: 'any-time' });
        }

        return expired.length;
      }),

    removeFinished: () =>
      removeFinishedSendTickets(
        deps.db,
        () => deps.now() - FINISHED_TICKET_KEEP_MS,
        reconcileAbortedHolds,
      ),

    recover: async () => {
      const removals = await readOpenRemovals(deps.db);

      const removing = new Set(removals.map((work) => work.targetId));

      for (const ticket of await listUnfinishedSendDones(deps.db)) {
        // Startup has already given this removal its turn. The receiver retries done.
        if (removing.has(ticket.imp_id)) {
          continue;
        }

        try {
          await finishDone(ticket);
        } catch (error) {
          getImpdLogger('move').warning('finishing a done after a restart: {error}', {
            ticket: ticket.id,
            error: getErrorMessage(error),
          });
        }
      }
    },
  };
}

// Writes `aborted` unless an outcome is on record, which it answers as it is. A write bound to the
// expiry refuses an expired ticket with GONE. The imp leaves `sending` and the set goes in the same
// transaction, so a ticket is never aborted with its imp still marked.
async function writeAborted(
  claims: Pick<MoveClaims, 'writeClaim'>,
  trx: ImpTransaction,
  nowMs: number,
  request: Readonly<{ ticketId: string; bound: SendWriteBound }>,
): Promise<SendAnswer> {
  const ticket = await requireSendTicket(trx, request.ticketId);

  const bound = request.bound;

  if (ticket.outcome !== null) {
    return { outcome: ticket.outcome, phase: ticket.phase };
  }

  if (bound === 'before-expiry' && ticket.expires_at <= nowMs) {
    throw new MoveRequestError('GONE', 'the move ticket has expired');
  }

  const outcome = await writeSendOutcome(trx, ticket.id, 'aborted', { atMs: nowMs, bound });

  invariant(outcome === 'aborted', `ticket ${ticket.id}: its abort wrote no outcome`);

  const imp = await readImpById(trx, ticket.imp_id);

  if (imp !== undefined && toMoveClaim(imp.claim)?.key === `leaving/${ticket.id}`) {
    await claims.writeClaim(trx, imp, `leaving/${ticket.id}`, null);
  }

  // A move reserves its holder at publication. Its index may be missing or
  // unreadable, so only the ticket and surviving indexes can establish ownership.
  const name = `move/${ticket.id}`;

  await trx.deleteFrom('set_indexes').where('name', '=', name).execute();

  const remaining = await trx
    .selectFrom('set_indexes')
    .select('name')
    .where('name', '=', name)
    .executeTakeFirst();

  invariant(remaining === undefined, `set ${name}: its index was not removed`);

  await reconcileAbortedHolds(trx, ticket.id);

  return { outcome: 'aborted', phase: ticket.phase };
}

async function requireSendTicket(db: ImpQueries, ticketId: string): Promise<SendTicketRecord> {
  const ticket = await readSendTicket(db, ticketId);

  if (ticket === undefined) {
    throw new MoveRequestError('NOT_FOUND', 'unknown move ticket');
  }

  return ticket;
}

async function reconcileAbortedHolds(trx: ImpTransaction, ticketId: string): Promise<boolean> {
  const name = `move/${ticketId}`;
  const holder = `set:${name}`;

  // A publication writes caller holds before it publishes an index. Let it
  // finish before deciding what the remaining indexes no longer need.
  const pending = await readOpenOperations(trx, { kind: ARTIFACT_PUBLISH_KIND });

  if (
    pending.some((operation) => isRecord(operation.params) && operation.params['holder'] === holder)
  ) {
    return false;
  }

  const siblings = await trx
    .selectFrom('set_indexes')
    .select(['name', 'index_json', 'digest'])
    .where('holder', '=', holder)
    .execute();

  const kept = new Set<string>();

  for (const sibling of siblings) {
    const parsed = OciIndexSchema.safeParse(JSON.parse(sibling.index_json));

    if (
      !parsed.success ||
      toSha256Digest(sibling.index_json) !== sibling.digest ||
      collectIndexArtifactIDs(parsed.data).length !== parsed.data.manifests.length
    ) {
      getImpdLogger('move').warning(
        'move {ticket} shares a holder with an unreadable set, keeping its holds',
        { ticket: ticketId },
      );

      return false;
    }

    for (const id of collectIndexArtifactIDs(parsed.data)) {
      kept.add(id);
    }
  }

  let remove = trx.deleteFrom('artifact_holders').where('holder', '=', holder);

  if (kept.size > 0) {
    remove = remove.where('artifact_id', 'not in', [...kept]);
  }

  await remove.execute();

  return true;
}
