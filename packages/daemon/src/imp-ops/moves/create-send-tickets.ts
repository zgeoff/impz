import { getErrorMessage } from '@impz/shared';
import type { Imps } from '../../imps/imps/imp-service';
import { readImpById, writeImpMove } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import {
  listExpiredSendTickets,
  listUnfinishedSendDones,
  readOpenSendTicket,
  readSendTicket,
} from '../../platform/db/read-send-ticket';
import type { SendTicketRecord } from '../../platform/db/read-send-ticket';
import { removeFinishedSendTickets } from '../../platform/db/remove-finished-send-tickets';
import type { SendWriteBound } from '../../platform/db/types';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeSendOutcome } from '../../platform/db/write-send-outcome';
import { isImpdError } from '../../platform/errors/impd-error';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { hashSecret } from '../../platform/secrets/hash-secret';
import type { OpaqueToken } from '../../platform/secrets/parse-opaque-token';
import { removeSetIndex } from '../artifact-sets/remove-set-index';
import { isSameHash, readTicketHeader } from './build-ticket-header';
import { MoveRequestError } from './move-request-error';
import type { PeerSigner } from './peer-signer';
import { readSendFetched } from './read-send-fetched';
import { recordSendTicket } from './record-send-ticket';
import type { SendTicketInput } from './record-send-ticket';
import type { CheckedSendTicket, SendAnswer, SetReader } from './types';
import { writeSendFetched } from './write-send-fetched';
import { writeSendRead } from './write-send-read';

export interface SendTicketsDeps {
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
  // a whole fetch; it writes nothing, and the accept writes that phase
  readonly readFetched: (checked: CheckedSendTicket) => Promise<CheckedSendTicket>;
  readonly accept: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly abort: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly ask: (checked: CheckedSendTicket) => Promise<SendAnswer>;
  readonly done: (checked: CheckedSendTicket) => Promise<SendAnswer>;

  // the ticket that this secret opens, for a read of its set
  readonly readSetReader: (ticket: OpaqueToken) => Promise<SetReader | null>;
  readonly recordRead: (ticketId: string, digest: string) => Promise<void>;
}

export interface SendTickets {
  readonly calls: SendCalls;
  readonly record: (input: Readonly<SendTicketInput>) => Promise<void>;

  // the ticket of an imp that nothing has ended: not aborted, and not done
  readonly readImpTicket: (impId: string) => Promise<SendTicketRecord | undefined>;

  // writes `aborted` for the ticket unless it has `moved`, and answers with the outcome on record
  readonly abortTicket: (ticket: SendTicketRecord, bound: SendWriteBound) => Promise<SendAnswer>;

  // aborts each ticket past its expiry that has no outcome; the number of tickets it aborted
  readonly expire: () => Promise<number>;

  // removes each finished ticket that expired more than 7 days ago; the number it removed
  readonly removeFinished: () => Promise<number>;

  // finishes each `done` that a restart cut short
  readonly recover: () => Promise<void>;
}

// how long a finished ticket stays after its expiry, for a receiver that restarts late to ask
const FINISHED_TICKET_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function createSendTickets(deps: SendTicketsDeps): SendTickets {
  const readAnswer = async (ticketId: string): Promise<SendAnswer> => {
    const ticket = await readSendTicket(deps.db, ticketId);

    if (ticket === undefined) {
      throw new MoveRequestError('NOT_FOUND', 'unknown move ticket');
    }

    return { outcome: ticket.outcome, phase: ticket.phase };
  };

  const abortTicket = async (
    ticket: SendTicketRecord,
    bound: SendWriteBound,
  ): Promise<SendAnswer> => {
    await withImpTransaction(deps.db, async (trx, at) => {
      const outcome = await writeSendOutcome(trx, ticket.id, 'aborted', {
        atMs: deps.now(),
        bound,
      });

      if (outcome === null) {
        throw new MoveRequestError('GONE', 'the move ticket has expired');
      }

      if (outcome !== 'aborted') {
        return;
      }

      const imp = await readImpById(trx, ticket.imp_id);

      if (imp?.moveState === 'sending') {
        await writeImpMove(trx, at, imp.id, null);
      }

      await removeSetIndex(trx, ticket.set_name);
    });

    return readAnswer(ticket.id);
  };

  // The fetched phase and the outcome each read the clock for their own write and land only while
  // the ticket is unexpired at that time. A refusal of either rolls back the whole transaction, so a
  // ticket that expires first stays as it was and the accept answers GONE.
  const writeAccepted = (ticket: SendTicketRecord): Promise<void> =>
    withImpTransaction(deps.db, async (trx, at) => {
      const read = await readSendTicket(trx, ticket.id);

      if (read === undefined) {
        throw new MoveRequestError('NOT_FOUND', 'unknown move ticket');
      }

      const current = await writeSendFetched(trx, read, deps.now());

      if (current.outcome === null && current.phase !== 'fetched') {
        throw new MoveRequestError(
          'CONFLICT',
          `an accept needs a fetched ticket, not ${current.phase}`,
        );
      }

      const outcome = await writeSendOutcome(trx, ticket.id, 'moved', {
        atMs: deps.now(),
        bound: 'before-expiry',
      });

      if (outcome === null) {
        throw new MoveRequestError('GONE', 'the move ticket has expired');
      }

      if (outcome !== 'moved') {
        return;
      }

      await trx
        .updateTable('move_send_tickets')
        .set({ phase: 'accepted' })
        .where('id', '=', ticket.id)
        .where('phase', '=', 'fetched')
        .where('expires_at', '>', deps.now())
        .execute();

      const imp = await readImpById(trx, ticket.imp_id);

      if (imp?.moveState === 'sending') {
        await writeImpMove(trx, at, imp.id, 'moved');
      }
    });

  // An accept's own step lands only before the expiry; after it, the next `ask` takes the step.
  const writeCommitted = async (ticketId: string, bound: SendWriteBound): Promise<void> => {
    const nowMs = deps.now();

    await deps.db
      .updateTable('move_send_tickets')
      .set({ phase: 'committed' })
      .where('id', '=', ticketId)
      .where('phase', '=', 'accepted')
      .$if(bound === 'before-expiry', (update) => update.where('expires_at', '>', nowMs))
      .execute();
  };

  const accept = async (checked: CheckedSendTicket): Promise<SendAnswer> => {
    await writeAccepted(checked.row);

    const written = await readAnswer(checked.row.id);

    if (written.outcome !== 'moved') {
      return written;
    }

    // the receiver takes the name over, so the tailnet name goes before it hears the answer
    await deps.releaseName().catch((error: unknown) => {
      getImpdLogger('move').warning('tailnet name not released yet: {error}', {
        error: getErrorMessage(error),
      });
    });

    await writeCommitted(checked.row.id, 'before-expiry');

    return readAnswer(checked.row.id);
  };

  const ask = async (checked: CheckedSendTicket): Promise<SendAnswer> => {
    const answer = await readAnswer(checked.row.id);

    if (answer.outcome === 'moved' && answer.phase === 'accepted') {
      await writeCommitted(checked.row.id, 'any-time');

      return readAnswer(checked.row.id);
    }

    return answer;
  };

  // Removes the copy that the sender kept, the imp first and then its set, and marks the ticket
  // done. A copy that is gone already is no failure, so a restart can run it again.
  const finishDone = async (ticket: SendTicketRecord): Promise<void> => {
    const imp = await readImpById(deps.db, ticket.imp_id);

    if (imp !== undefined) {
      try {
        await deps.imps.destroyImp({ kind: 'resolved', imp }, { isMove: true });
      } catch (error) {
        if (!isImpdError(error, 'NOT_FOUND')) {
          throw error;
        }
      }
    }

    await withImpTransaction(deps.db, (trx) => removeSetIndex(trx, ticket.set_name));

    await deps.db
      .updateTable('move_send_tickets')
      .set({ done_at: deps.now() })
      .where('id', '=', ticket.id)
      .where('done_at', 'is', null)
      .execute();
  };

  const done = async (checked: CheckedSendTicket): Promise<SendAnswer> => {
    const answer = await readAnswer(checked.row.id);

    if (answer.outcome !== 'moved') {
      throw new MoveRequestError('CONFLICT', 'nothing to remove: this move has no moved outcome');
    }

    if (checked.row.done_at === null) {
      await deps.db
        .updateTable('move_send_tickets')
        .set({ done_requested_at: deps.now() })
        .where('id', '=', checked.row.id)
        .where('done_requested_at', 'is', null)
        .execute();

      await finishDone(checked.row);
    }

    return answer;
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

        if (
          row === undefined ||
          !isSameHash(row.secret_sha256, hashSecret(ticket.secret).toString('hex'))
        ) {
          throw new MoveRequestError('UNAUTHORIZED', 'unknown move ticket');
        }

        return { row, ticket };
      },
      readFetched: async (checked) => ({
        ...checked,
        row: await readSendFetched(deps.db, checked.row),
      }),
      accept,
      abort: (checked) => abortTicket(checked.row, 'before-expiry'),
      ask,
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
      recordRead: (ticketId, digest) =>
        deps.db
          .transaction()
          .execute((trx) => writeSendRead(trx, { ticketId, digest, nowMs: deps.now() })),
    },

    record: (input) => recordSendTicket(deps, input),

    readImpTicket: (impId) => readOpenSendTicket(deps.db, impId),

    abortTicket,

    expire: async () => {
      const expired = await listExpiredSendTickets(deps.db, deps.now());

      for (const ticket of expired) {
        await abortTicket(ticket, 'any-time');
      }

      return expired.length;
    },

    removeFinished: () => removeFinishedSendTickets(deps.db, deps.now() - FINISHED_TICKET_KEEP_MS),

    recover: async () => {
      for (const ticket of await listUnfinishedSendDones(deps.db)) {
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
