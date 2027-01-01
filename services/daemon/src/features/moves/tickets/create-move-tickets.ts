import type { Refused } from '../../../core/tables/refused';
import type { PeerDeps } from '../peers/send-to-peer';
import { createChangeWatch } from './create-change-watch';
import type { ChangeWatch } from './create-change-watch';
import { createOfferFiles } from './create-offer-files';
import { createOfferReads } from './create-offer-reads';
import { createPeerCalls } from './create-peer-calls';
import { createReceiver } from './create-receiver';
import { createSender } from './create-sender';
import type { Sender } from './create-sender';
import { createTicketLoop } from './create-ticket-loop';
import type { TicketLoopDeps } from './create-ticket-loop';
import { createTicketResponder } from './create-ticket-responder';
import type { TicketResponder } from './create-ticket-responder';
import { readSendTicket } from './read-send-ticket';
import type {
  CheckAbort,
  DiskReader,
  DiskWriter,
  MoveTicket,
  ReceiverDeps,
  SenderDeps,
  TicketDeps,
} from './types';

export interface MoveTicketsDeps
  extends
    Omit<ReceiverDeps, 'disks' | 'files' | 'peers' | 'trigger'>,
    Pick<SenderDeps, 'departures'>,
    Pick<TicketLoopDeps, 'runSoon'> {
  readonly files: ReceiverDeps['files'] & SenderDeps['files'];
  readonly disks: DiskReader & DiskWriter;
  readonly newID: () => string;
  readonly peer: PeerDeps;
}

export interface MoveTickets
  extends TicketResponder, Pick<ChangeWatch, 'onChange'>, Pick<Sender, 'sendImp'> {
  readonly abortMove: (ticket: MoveTicket, check: CheckAbort) => Promise<Refused | null>;

  // goes on with every open ticket that nobody works on
  readonly run: () => Promise<void>;

  // At a start: gives back each imp whose move wasn't ready, lets go of what an ended ticket still
  // holds, and forgets the tickets of long ago
  readonly recover: () => Promise<void>;
}

// The tickets of one host: it answers the calls about them, and takes each open one on
export function createMoveTickets(input: MoveTicketsDeps): MoveTickets {
  const watch = createChangeWatch(input.transact);

  const deps = {
    ...input,
    transact: watch.transact,
    peers: createPeerCalls(input.peer),
    trigger: (ticket: string) => {
      loop.trigger(ticket);
    },
  };

  const offerFiles = createOfferFiles(deps);
  const reads = createOfferReads(deps, offerFiles.openBlob);
  const receiver = createReceiver(deps);
  const sender = createSender({ ...deps, offerFiles, isRead: reads.isRead });

  const loop = createTicketLoop({
    runStep: async (ticket) => {
      const sent = await readSendTicket(deps.tables, ticket);

      return sent === null ? receiver.runStep(ticket) : sender.runStep(sent);
    },
    listOpen: async () => {
      const sent = await sender.listOpen();
      const received = await receiver.listOpen();

      return [...sent, ...received];
    },
    runSoon: deps.runSoon,
    wait: deps.wait,
    stopping: deps.stopping,
    log: deps.log,
  });

  const removeEnded = makeRemoveEnded(deps);

  return {
    ...createTicketResponder(deps, { receiver, sender, reads }),
    onChange: watch.onChange,
    sendImp: sender.sendImp,
    abortMove: (ticket, check) =>
      ticket.side === 'source'
        ? sender.abortMove(ticket.row.id, check)
        : receiver.abortMove(ticket.row.id, check),
    run: loop.run,
    recover: async () => {
      await sender.endCut();

      await removeEnded();
    },
  };
}

const DAY_MS = 86_400_000;

// how long `moves.status` still tells of a move that ended
const KEPT_MS = 30 * DAY_MS;

function makeRemoveEnded(
  deps: Pick<TicketDeps, 'tables' | 'transact' | 'nowMs'> &
    Pick<SenderDeps, 'buildHolder'> & {
      readonly files: Pick<ReceiverDeps['files'], 'dropFiles'>;
    },
) {
  const tables = deps.tables;

  return async (): Promise<void> => {
    await deps.transact(async (trx) => {
      const sent = await tables
        .select(trx)
        .from('send_tickets')
        .whereIn('phase', ['removed', 'aborted'])
        .list();

      const received = await tables
        .select(trx)
        .from('receive_tickets')
        .whereIn('phase', ['here', 'done', 'dropped'])
        .list();

      for (const row of [...sent, ...received]) {
        await deps.files.dropFiles(trx, { holder: deps.buildHolder(row.id) });
      }

      const keptSinceMs = deps.nowMs() - KEPT_MS;

      // A host may go back to a database copy of any age, and only the ticket of an imp that was
      // handed over says that the copy would bring back an imp which another host runs.
      for (const row of sent.filter(
        (each) => each.phase === 'aborted' && each.changedAtMs < keptSinceMs,
      )) {
        await tables.remove(trx, 'send_tickets', { id: row.id });
      }

      // the source hasn't heard yet of an imp that is `here`
      for (const row of received.filter(
        (each) => each.phase !== 'here' && each.changedAtMs < keptSinceMs,
      )) {
        await tables.remove(trx, 'receive_tickets', { id: row.id });
      }

      return null;
    });
  };
}
