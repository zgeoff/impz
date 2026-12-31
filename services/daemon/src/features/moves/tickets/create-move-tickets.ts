import type { PeerDeps } from '../peers/send-to-peer';
import { createPeerCalls } from './create-peer-calls';
import { createReceiver } from './create-receiver';
import { createTicketLoop } from './create-ticket-loop';
import type { TicketLoop, TicketLoopDeps } from './create-ticket-loop';
import { createTicketResponder } from './create-ticket-responder';
import type { TicketResponder } from './create-ticket-responder';
import type { ReceiverDeps } from './types';

export interface MoveTicketsDeps
  extends Omit<ReceiverDeps, 'peers' | 'trigger'>, Pick<TicketLoopDeps, 'runSoon' | 'wait'> {
  readonly peer: PeerDeps;
}

export type MoveTickets = TicketResponder & Pick<TicketLoop, 'run'>;

// The tickets of one host: it answers the calls about them, and takes each open one on
export function createMoveTickets(deps: MoveTicketsDeps): MoveTickets {
  const receiver = createReceiver({
    ...deps,
    peers: createPeerCalls(deps.peer),
    trigger: (ticket) => {
      loop.trigger(ticket);
    },
  });

  const loop = createTicketLoop({
    runStep: receiver.runStep,
    listOpen: receiver.listOpen,
    runSoon: deps.runSoon,
    wait: deps.wait,
    stopping: deps.stopping,
    log: deps.log,
  });

  return { respond: createTicketResponder(deps, receiver).respond, run: loop.run };
}
