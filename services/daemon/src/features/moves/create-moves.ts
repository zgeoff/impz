import type { MoveSetSent, MoveStatus } from '@impz/api';
import { match } from 'ts-pattern';
import { buildRefused } from '../../core/build-refused';
import { isRefused } from '../../core/is-refused';
import type { Ask, Feature, ImpID, Refused } from '../../core/types';
import {
  DoneAskSchema,
  DropAskSchema,
  FileAskSchema,
  OpenAskSchema,
  TicketAskSchema,
  WantedSchema,
} from './constants';
import { createReceiver } from './create-receiver';
import { createSender } from './create-sender';
import { createTicketLoop } from './create-ticket-loop';
import { MOVE_MIGRATIONS } from './move-migrations';
import type { MoveTables, MovesNeeds, PeerCall, StepResult } from './types';

const POLL_MS = 250;
const HEARD = { kind: 'heard' } as const;
const GIVEN_UP = { code: 'CONFLICT', message: 'somebody aborted the move' };

export type Moves = ReturnType<typeof createMoves>;

// Moves between two hosts, on the core's operations alone. The tickets hold where each one stands.
export function createMoves(needs: MovesNeeds) {
  const tables = needs.openTables<MoveTables>({
    feature: 'moves',
    own: { send_tickets: true, receive_tickets: true },
  });

  const claims = needs.openClaims({
    feature: 'moves',

    // Works from the ticket alone. A move that never got to its offer is over; the loop goes on with
    // each other one.
    recover: async (imp, key) => {
      const [stage, ticket = ''] = key.split('/');

      const row = await sender.readTicket(ticket);

      if (stage === 'leaving' && row?.phase === 'preparing') {
        const aborted = await sender.abortMove(ticket, {
          code: 'CONFLICT',
          message: 'impd stopped before the imp was offered',
        });

        if (isRefused(aborted)) {
          throw new Error(`${imp.name} stays claimed: ${aborted.message}`);
        }
      }
    },
  });

  const holds = needs.openHolds('moves');
  const parts = { tables, claims, buildHolder: holds.buildHolder };

  const runStep = async (id: string): Promise<StepResult> => {
    const sent = await sender.readTicket(id);

    if (sent !== undefined) {
      return sender.runStep(sent);
    }

    const received = await receiver.readTicket(id);

    return received === undefined ? 'wait' : receiver.runStep(received);
  };

  const trigger = createTicketLoop(needs, runStep);
  const sender = createSender(needs, { ...parts, trigger });
  const receiver = createReceiver(needs, { ...parts, trigger });

  const readNewest = async (impID: ImpID) => {
    const sent = await sender.listTickets();
    const received = await receiver.listTickets();

    return {
      sent: pickNewest(sent.filter((row) => row.impID === impID)),
      received: pickNewest(received.filter((row) => row.impID === impID)),
    };
  };

  const answerCall = (peer: string, call: PeerCall, ask: unknown): Promise<unknown> =>
    match(call)
      .with('check', () => receiver.checkRoomFor(WantedSchema.parse(ask)))
      .with('open', () => receiver.openMove(OpenAskSchema.parse(ask), peer))
      .with('index', () => sender.readIndex(TicketAskSchema.parse(ask).ticket, peer))
      .with('accept', () => sender.acceptMove(TicketAskSchema.parse(ask).ticket, peer))
      .with('done', () => {
        const done = DoneAskSchema.parse(ask);

        return sender.finishMove(done.ticket, peer, done.left);
      })
      .with('drop', async () => {
        const drop = DropAskSchema.parse(ask);

        const row = await sender.readTicket(drop.ticket);

        return row?.peer === peer
          ? sender.abortMove(drop.ticket, drop.why)
          : buildRefused('NOT_FOUND', `no move ${drop.ticket}`);
      })
      .exhaustive();

  const readStatus = async (impID: ImpID): Promise<MoveStatus> => {
    const newest = await readNewest(impID);

    const sent = newest.sent;
    const received = newest.received;

    if (received?.phase === 'fetching' || received?.phase === 'asking') {
      return {
        state: 'receiving',
        set: null,
        receive: { ticketId: received.id, peer: received.peer },
      };
    }

    if (sent === undefined) {
      return { state: null, set: null };
    }

    const seen = match(sent.phase)
      .returnType<
        Pick<MoveStatus, 'state'> & Pick<NonNullable<MoveStatus['set']>, 'phase' | 'outcome'>
      >()
      .with('preparing', 'offered', () => ({ state: 'sending', phase: 'open', outcome: null }))
      .with('moved', 'removing', () => ({ state: 'moved', phase: 'accepted', outcome: 'moved' }))
      .with('removed', () => ({ state: null, phase: 'committed', outcome: 'moved' }))
      .with('aborted', () => ({ state: null, phase: 'open', outcome: 'aborted' }))
      .exhaustive();

    return {
      state: seen.state,
      set: { ticketId: sent.id, phase: seen.phase, outcome: seen.outcome, peer: sent.peer },
    };
  };

  const feature: Feature = {
    name: 'moves',
    migrations: MOVE_MIGRATIONS,
    afterImps: async () => {
      const tickets = [...(await sender.listTickets()), ...(await receiver.listTickets())];

      for (const ticket of tickets) {
        if (['removed', 'aborted', 'done', 'dropped'].includes(ticket.phase)) {
          await needs.transact(async (trx) => {
            await needs.files.dropFiles(trx, holds.buildHolder(ticket.id));

            return null;
          });
        } else {
          trigger(ticket.id);
        }
      }
    },
  };

  return {
    feature,
    readStatus,

    // Answers once the other host has the imp and this one's copy is gone. The move goes on when
    // nobody waits.
    send: async (ask: Ask, to: string): Promise<MoveSetSent | Refused> => {
      const started = await sender.startMove(ask, to);

      if (isRefused(started)) {
        return started;
      }

      for (;;) {
        const row = await sender.readTicket(started);

        if (row?.phase === 'removed') {
          return { ticketId: started, phase: 'committed' };
        }

        if (row?.phase === 'aborted') {
          return buildRefused(
            'CONFLICT',
            `the move was aborted, and the imp stays here: ${String(row.why)}`,
          );
        }

        await needs.wait(POLL_MS);
      }
    },

    abort: async (impID: ImpID): Promise<MoveStatus | Refused> => {
      const newest = await readNewest(impID);

      const sent = newest.sent;
      const received = newest.received;
      const isArriving = received !== undefined && received.phase !== 'done';

      if (!isArriving && sent === undefined) {
        return buildRefused('CONFLICT', 'no move of this imp is under way');
      }

      const refused = isArriving
        ? await receiver.abortMove(received, GIVEN_UP)
        : await sender.abortMove(sent?.id ?? '', GIVEN_UP);

      return refused ?? readStatus(impID);
    },

    // what a call that the peer signed gets back
    answerPeer: async (peer: string, call: PeerCall, ask: unknown): Promise<unknown> => {
      const answer = await answerCall(peer, call, ask);

      return answer === null ? HEARD : answer;
    },

    // the file that the peer may read, and its sha256
    readFilePath: async (
      peer: string,
      ask: unknown,
    ): Promise<{ path: string; digest: string } | null> => {
      const wanted = FileAskSchema.parse(ask);

      const path = await sender.readFilePath(wanted.ticket, peer, wanted.digest);

      return path === null ? null : { path, digest: wanted.digest };
    },
  };
}

function pickNewest<T extends { readonly changedAtMs: number }>(rows: readonly T[]): T | undefined {
  return rows.toSorted((first, second) => second.changedAtMs - first.changedAtMs)[0];
}
